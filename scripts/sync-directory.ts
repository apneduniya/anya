#!/usr/bin/env node
/**
 * Orchestrates one directory sync run (ADR 0009,
 * agents/architecture/directory-sync.md): fetch sheet rows → parse/normalise
 * → LLM domain/role matching → combine → diff against DB state → print a
 * summary → write only with `--apply`.
 *
 * Usage:
 *   pnpm sync:directory                  # dry run — prints the plan, writes nothing
 *   pnpm sync:directory --apply          # writes contacts/directory_profiles/role_grants
 *   pnpm sync:directory --apply --allow-empty
 *     # required in addition to --apply if the sheet has 0 usable rows and
 *     # sync grants already exist — see assertNotAccidentalMassRevoke below.
 *
 * Dry-run by default, matching `pnpm seed:org`'s established idempotent-but-
 * reviewable pattern: a human sees exactly what would change — how many
 * creates, revokes, flagged rows — before anything touches `role_grants`.
 *
 * `SOURCE_SYSTEM` below is this script's one composition-root literal
 * (`src/index.ts`'s `TRANSPORT_VENDOR` is the same idea): the only place a
 * `DirectorySource` adapter is chosen. Swapping to Notion later means adding
 * a `src/directory/notion/` adapter and changing this one line, per ADR 0009.
 */
import { eq } from "drizzle-orm";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import {
  domains as domainsTable,
  roleTiers as roleTiersTable,
} from "../src/db/schema.js";
import { combineRowsWithMatches } from "../src/directory/matched-row.js";
import { createGoogleSheetsDirectorySource } from "../src/directory/google-sheets/index.js";
import { matchAllRows } from "../src/directory/llm/index.js";
import { computePlan, type ReconciliationPlan } from "../src/directory/plan.js";
import {
  applyPlan,
  loadDomainIdBySlug,
  loadExistingSyncGrants,
  loadRoleTierIdBySlug,
} from "../src/directory/reconcile.js";
import { parseRows, type UnparseableRow } from "../src/directory/row.js";
import { getOrganization } from "../src/identity/index.js";
import {
  ConfigError,
  VendorError,
  createLogger,
  systemClock,
} from "../src/lib/index.js";

const SOURCE_SYSTEM = "google_sheets";

/**
 * A sheet that produced zero usable rows (cleared by accident, header row
 * renamed so every phone cell reads blank, wrong-but-existing tab left
 * configured) is indistinguishable from "everyone was actually removed" to
 * `computePlan` — level-triggered reconciliation has no memory of the
 * previous run to compare against. Left unguarded, `--apply` would revoke
 * every single `directory_sync` grant in one run. `--allow-empty` is the
 * explicit escape hatch for the genuinely-empty case (a brand new org with
 * no leads seeded yet).
 */
function assertNotAccidentalMassRevoke(
  parsedRowCount: number,
  existingGrantCount: number,
  allowEmpty: boolean,
): void {
  if (parsedRowCount > 0 || existingGrantCount === 0 || allowEmpty) return;
  throw new ConfigError(
    `refusing to apply: the sheet produced 0 usable rows but ${existingGrantCount} directory-sync grant(s) ` +
      `currently exist — applying this would revoke all of them. Check DIRECTORY_SHEET_NAME and the phone ` +
      `column header, or pass --allow-empty if the sheet is genuinely meant to be empty right now.`,
  );
}

function printSummary(
  plan: ReconciliationPlan,
  skipped: readonly UnparseableRow[],
  apply: boolean,
): void {
  process.stdout.write(
    `\n${apply ? "Applying" : "Dry run"} — directory sync summary\n`,
  );
  process.stdout.write(
    `  rows skipped (unparseable/duplicate phone): ${skipped.length}\n`,
  );
  process.stdout.write(
    `  contacts to upsert:      ${plan.contactUpserts.length}\n`,
  );
  process.stdout.write(
    `  directory profiles:      ${plan.profileUpserts.length}\n`,
  );
  process.stdout.write(
    `  role grants to create:   ${plan.grantsToCreate.length}\n`,
  );
  process.stdout.write(
    `  role grants to revoke:   ${plan.grantsToRevoke.length}\n`,
  );
  process.stdout.write(
    `  rows flagged for review: ${plan.flaggedRows.length}\n`,
  );

  if (skipped.length > 0) {
    process.stdout.write(
      "\n  skipped rows (never reached matching or a write):\n",
    );
    for (const s of skipped)
      process.stdout.write(`    row ${s.rowNumber}: ${s.reason}\n`);
  }
  if (plan.flaggedRows.length > 0) {
    process.stdout.write(
      "\n  flagged rows (contact/profile still upserted; no grant written):\n",
    );
    for (const f of plan.flaggedRows)
      process.stdout.write(`    row ${f.rowNumber}: ${f.reason}\n`);
  }
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const allowEmpty = process.argv.includes("--allow-empty");
  const config = loadConfig();
  const log = createLogger({
    level: config.logLevel,
    pretty: config.nodeEnv === "development",
  });

  if (
    !config.directorySync.spreadsheetId ||
    !config.directorySync.serviceAccountKeyPath
  ) {
    throw new ConfigError(
      "DIRECTORY_SHEET_ID and DIRECTORY_SERVICE_ACCOUNT_KEY_PATH must both be set — see agents/workflows/google-sheets-setup.md",
    );
  }
  if (!config.model.anthropicApiKey) {
    throw new ConfigError(
      "ANTHROPIC_API_KEY must be set — the sync needs it for domain/role matching",
    );
  }

  const { db, close } = connect(config.databaseUrl);
  try {
    const organization = await getOrganization(db, config.organizationSlug);
    if (!organization) {
      throw new ConfigError(
        "no organization seeded yet — run `pnpm seed:org <profile>` first",
      );
    }

    const [domainOptions, roleTierOptions] = await Promise.all([
      db
        .select({ slug: domainsTable.slug, name: domainsTable.name })
        .from(domainsTable)
        .where(eq(domainsTable.organizationId, organization.id)),
      db
        .select({ slug: roleTiersTable.slug, name: roleTiersTable.name })
        .from(roleTiersTable)
        .where(eq(roleTiersTable.organizationId, organization.id)),
    ]);
    // Case 12 (directory-sync.md): zero domains/tiers configured is a normal
    // state for an org that only grants org-wide roles, or hasn't been fully
    // profiled yet — worth a warning so the operator isn't surprised by an
    // all-flagged run, but never an error.
    if (domainOptions.length === 0) {
      log.warn(
        "no domains configured for this organization — every non-blank domain text will be flagged, not matched",
      );
    }
    if (roleTierOptions.length === 0) {
      log.warn(
        "no role tiers configured for this organization — no row can produce a role grant",
      );
    }

    log.info(
      {
        spreadsheetId: config.directorySync.spreadsheetId,
        sheetName: config.directorySync.sheetName,
      },
      "directory sync: fetching sheet rows",
    );
    const source = createGoogleSheetsDirectorySource({
      spreadsheetId: config.directorySync.spreadsheetId,
      sheetName: config.directorySync.sheetName,
      serviceAccountKeyPath: config.directorySync.serviceAccountKeyPath,
    });
    const rawRows = await source.fetchRows();
    log.info({ count: rawRows.length }, "directory sync: fetched rows");

    const { parsed, skipped } = parseRows(
      rawRows,
      config.directorySync.columns,
      config.directorySync.socialColumns,
      config.directorySync.defaultCountry,
    );
    for (const s of skipped)
      log.warn(
        { rowNumber: s.rowNumber, reason: s.reason },
        "directory sync: row skipped",
      );

    const matches = await matchAllRows(
      { apiKey: config.model.anthropicApiKey, model: config.model.main },
      { log },
      parsed.map((r) => ({
        rowNumber: r.rowNumber,
        domainText: r.domainText,
        roleText: r.roleText,
      })),
      domainOptions,
      roleTierOptions,
    );
    const matchedRows = combineRowsWithMatches(parsed, matches);

    const [domainIdBySlug, roleTierIdBySlug, existingSyncGrants] =
      await Promise.all([
        loadDomainIdBySlug(db, organization.id),
        loadRoleTierIdBySlug(db, organization.id),
        loadExistingSyncGrants(db, organization.id),
      ]);

    const plan = computePlan(
      matchedRows,
      existingSyncGrants,
      domainIdBySlug,
      roleTierIdBySlug,
    );
    printSummary(plan, skipped, apply);

    if (apply) {
      assertNotAccidentalMassRevoke(
        parsed.length,
        existingSyncGrants.length,
        allowEmpty,
      );
    }

    if (!apply) {
      process.stdout.write(
        "\nDry run — no changes were written. Re-run with --apply to write these changes.\n",
      );
      return;
    }

    const result = await applyPlan(
      db,
      systemClock,
      organization.id,
      plan,
      SOURCE_SYSTEM,
    );
    process.stdout.write(
      `\nApplied: ${result.contactsUpserted} contact(s) upserted, ${result.profilesUpserted} profile(s) upserted, ` +
        `${result.grantsCreated} grant(s) created, ${result.grantsRevoked} grant(s) revoked.\n`,
    );
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  if (error instanceof VendorError) {
    process.stderr.write(
      `fatal: ${error.vendor} (${error.failure}): ${error.message}\n`,
    );
  } else {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`fatal: ${message}\n`);
  }
  process.exitCode = 1;
});
