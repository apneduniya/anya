#!/usr/bin/env node
/**
 * Backfills a WhatsApp text export (`_chat.txt`, "Export Chat" → "Without
 * Media") into `messages`/`contacts`, upserts a `directory_profiles` row for
 * every resolved sender (the "who is who" half), then runs the same
 * memory-extraction pass a live turn runs (`memory/extract.ts`) over every
 * newly-inserted row (the "what they do" half) — so Anya's recall and the
 * chapter's roster both pick up history she never actually saw live.
 *
 * This process reads the export file directly from disk and never sends its
 * content anywhere except: (a) into this same local Postgres database, and
 * (b) the OpenAI extraction classifier call, which is the exact same call a
 * live message already goes through — no different exposure than ordinary
 * chapter usage.
 *
 * Idempotent: every inserted message's `providerMessageId` is a stable hash
 * of (chat, sender, timestamp, text) — see `syntheticMessageId` — so
 * re-running against a longer export of the same chat only inserts what's
 * new, and only runs extraction over rows this run actually inserted.
 *
 * This dedup only protects against re-running *this script* twice — it
 * knows nothing about messages Anya already recorded live via WhatsApp
 * directly (a different `sourceVendor`, a different providerMessageId
 * scheme) once she was actually added to the chat. If the export's tail
 * overlaps a period she was already live for, pass `--before <ISO timestamp
 * of her earliest live-recorded message>` to exclude that overlap rather
 * than duplicate it.
 *
 * Usage:
 *   pnpm import:whatsapp-history --file ~/Downloads/_chat.txt \
 *     --chat-label "Main Group" [--self-phone +91XXXXXXXXXX] [--self-name "Your Name"] \
 *     [--overrides overrides.json] [--date-format DMY|MDY] [--skip-profiles] \
 *     [--before 2026-08-15T07:36:20Z] [--limit 500] [--dry-run]
 *
 * `--dry-run` parses and resolves names but writes nothing — use it first to
 * check the resolved/unresolved counts before trusting six months of data to
 * this. Unresolved sender names are printed to *your own terminal only* (this
 * process never sends them elsewhere) so you can add `--overrides` entries;
 * avoid pasting that output back into a chat session if you want to keep
 * real names/numbers out of it.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import { createLogger } from "../src/lib/index.js";
import { createOpenAiEmbedder } from "../src/embeddings/index.js";
import { getOrganization } from "../src/identity/organization.js";
import { getChapterGroups } from "../src/identity/groups.js";
import {
  resolveGroupTargetByLabel,
  upsertMemberProfile,
} from "../src/identity/roles-repository.js";
import {
  AppleScriptPermissionError,
  exportMacContacts,
  type ContactEntry,
} from "../src/import/macos-contacts.js";
import { NameResolver } from "../src/import/name-resolution.js";
import {
  insertHistoricalMessagesBatch,
  type HistoricalMessageInput,
} from "../src/import/historical-message.js";
import {
  parseWhatsAppExport,
  type DateOrder,
} from "../src/import/whatsapp-export-parser.js";
import { extractMemoriesFromTurn } from "../src/memory/extract.js";
import { deriveTurnScope } from "../src/scope/index.js";
import { toJid } from "../src/transport/jid.js";
import type { Jid } from "../src/transport/jid.js";
import type { MessageKind } from "../src/transport/types.js";

const { values: args } = parseArgs({
  options: {
    file: { type: "string" },
    chat: { type: "string" },
    "chat-label": { type: "string" },
    "contacts-json": { type: "string" },
    "contacts-cache": {
      type: "string",
      default: ".anya-import-cache/contacts.json",
    },
    "skip-contacts-lookup": { type: "boolean", default: false },
    overrides: { type: "string" },
    "self-phone": { type: "string" },
    "self-name": { type: "string" },
    "date-format": { type: "string", default: "DMY" },
    "skip-profiles": { type: "boolean", default: false },
    concurrency: { type: "string", default: "4" },
    limit: { type: "string" },
    /** Excludes any historical line at or after this timestamp — the fix for
     * a real gap: this script's own dedup only protects against re-running
     * itself, it knows nothing about messages Anya already recorded live
     * (a different `sourceVendor`, a different providerMessageId scheme) once
     * she was actually added to the chat. Without a cutoff, backfilling an
     * export whose tail overlaps live coverage creates duplicate rows for
     * that overlap. */
    before: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});

const config = loadConfig();
const log = createLogger({ level: config.logLevel, pretty: config.logPretty });

function usageError(message: string): never {
  process.stderr.write(`${message}\n`);
  process.stderr.write(
    "usage: pnpm import:whatsapp-history --file <_chat.txt> (--chat <jid> | --chat-label <label>) [options]\n",
  );
  process.exit(1);
}

if (!args.file) usageError("--file is required");
if (!args.chat && !args["chat-label"]) {
  usageError("one of --chat or --chat-label is required");
}
if (args["date-format"] !== "DMY" && args["date-format"] !== "MDY") {
  usageError("--date-format must be DMY or MDY");
}
const dateOrder: DateOrder = args["date-format"] as DateOrder;

const limit = args.limit ? Number(args.limit) : undefined;
if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
  usageError("--limit must be a positive number");
}
const concurrency = Number(args.concurrency);
if (!Number.isFinite(concurrency) || concurrency <= 0) {
  usageError("--concurrency must be a positive number");
}

const beforeCutoff = args.before ? new Date(args.before) : undefined;
if (beforeCutoff !== undefined && Number.isNaN(beforeCutoff.getTime())) {
  usageError("--before must be a valid ISO 8601 timestamp");
}

const contactEntrySchema = z.object({
  name: z.string(),
  phones: z.array(z.string()),
});
const overridesSchema = z.record(z.string(), z.string());

function readJsonFile<T>(path: string, schema: z.ZodType<T>): T {
  const raw = JSON.parse(readFileSync(resolvePath(path), "utf8"));
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `${path} does not match the expected shape:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
    );
  }
  return parsed.data;
}

/** A stable, content-derived id so re-running against a longer export of the
 * same chat never inserts the same historical line twice — the same
 * (chatId, providerMessageId) dedup key `recordInboundMessage` already
 * relies on for live-redelivery, repurposed here for re-import safety. */
function syntheticMessageId(
  chatId: string,
  senderJid: string,
  sentAt: Date,
  text: string,
): string {
  const hash = createHash("sha256")
    .update(`${chatId}|${senderJid}|${sentAt.toISOString()}|${text}`)
    .digest("hex");
  return `import:${hash.slice(0, 40)}`;
}

const MEDIA_PLACEHOLDER_KINDS: ReadonlyMap<string, MessageKind> = new Map([
  ["<media omitted>", "unsupported"],
  ["image omitted", "image"],
  ["video omitted", "video"],
  ["audio omitted", "audio"],
  ["sticker omitted", "sticker"],
  ["document omitted", "document"],
  ["gif omitted", "video"],
  ["contact card omitted", "unsupported"],
]);

function inferKind(text: string): MessageKind {
  return MEDIA_PLACEHOLDER_KINDS.get(text.trim().toLowerCase()) ?? "text";
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  limitConcurrent: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      await fn(item, index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limitConcurrent, items.length) }, worker),
  );
}

async function main(): Promise<void> {
  const filePath = args.file;
  if (!filePath) return usageError("--file is required");

  const raw = readFileSync(resolvePath(filePath), "utf8");
  const { messages: parsed } = parseWhatsAppExport(raw, dateOrder);
  const withinCutoff =
    beforeCutoff !== undefined
      ? parsed.filter((m) => m.sentAt < beforeCutoff)
      : parsed;
  const bounded =
    limit !== undefined ? withinCutoff.slice(0, limit) : withinCutoff;
  if (beforeCutoff !== undefined) {
    log.info(
      {
        before: beforeCutoff.toISOString(),
        excludedByCutoff: parsed.length - withinCutoff.length,
      },
      "import: excluded lines at/after --before cutoff",
    );
  }
  // Derived from `bounded`, not the parser's own whole-file count — otherwise
  // `--limit` reports a system-line count from lines outside the slice being
  // tested, which can exceed `totalLines` and makes no sense to the reader.
  const systemLineCount = bounded.filter((m) => m.senderName === null).length;
  log.info(
    { totalLines: bounded.length, systemLineCount },
    "import: parsed export file",
  );

  // ── Contact resolution ──────────────────────────────────────────────────
  let contactEntries: readonly ContactEntry[] = [];
  if (args["contacts-json"]) {
    contactEntries = readJsonFile(
      args["contacts-json"],
      z.array(contactEntrySchema),
    );
  } else if (!args["skip-contacts-lookup"]) {
    const cachePath = resolvePath(
      args["contacts-cache"] ?? ".anya-import-cache/contacts.json",
    );
    if (existsSync(cachePath)) {
      contactEntries = readJsonFile(cachePath, z.array(contactEntrySchema));
      log.info({ cachePath }, "import: loaded cached Contacts export");
    } else if (process.platform === "darwin") {
      try {
        contactEntries = await exportMacContacts();
        mkdirSync(dirname(cachePath), { recursive: true });
        writeFileSync(cachePath, JSON.stringify(contactEntries, null, 2));
        log.info(
          { count: contactEntries.length, cachePath },
          "import: exported and cached macOS Contacts",
        );
      } catch (cause) {
        if (cause instanceof AppleScriptPermissionError) {
          log.error({ err: cause.message }, "import: Contacts access refused");
          process.exit(1);
        }
        throw cause;
      }
    } else {
      log.warn(
        "import: not on macOS and no --contacts-json given — resolving only raw-number senders and overrides",
      );
    }
  }

  const overrides = args.overrides
    ? readJsonFile(args.overrides, overridesSchema)
    : {};
  const overridesWithSelf: Record<string, string> = { ...overrides };
  if (args["self-phone"]) {
    overridesWithSelf.you = args["self-phone"];
  }

  const resolver = new NameResolver(
    contactEntries,
    overridesWithSelf,
    config.phoneDefaultCountry,
  );

  const displayNameOverride = new Map<string, string>();
  if (args["self-name"]) displayNameOverride.set("you", args["self-name"]);

  const senderNames = new Set(
    bounded.map((m) => m.senderName).filter((n): n is string => n !== null),
  );

  const resolvedBySenderName = new Map<
    string,
    { jid: Jid; displayName: string }
  >();
  const unresolved: { name: string; reason: "ambiguous" | "not_found" }[] = [];
  const resolutionCounts = { override: 0, "raw-number": 0, contacts: 0 };

  for (const name of senderNames) {
    const outcome = resolver.resolve(name);
    if (!outcome.ok) {
      unresolved.push({ name, reason: outcome.reason });
      continue;
    }
    resolutionCounts[outcome.resolved.via]++;
    const digits = outcome.resolved.e164.replace(/^\+/, "");
    resolvedBySenderName.set(name, {
      jid: toJid(`${digits}@s.whatsapp.net`),
      displayName: displayNameOverride.get(name.toLowerCase()) ?? name,
    });
  }

  log.info(
    {
      distinctSenders: senderNames.size,
      resolvedViaOverride: resolutionCounts.override,
      resolvedViaRawNumber: resolutionCounts["raw-number"],
      resolvedViaContacts: resolutionCounts.contacts,
      unresolvedCount: unresolved.length,
    },
    "import: name resolution summary",
  );
  if (unresolved.length > 0) {
    process.stdout.write(
      "\nUnresolved sender names (local terminal output only — this process " +
        "never sends this elsewhere; avoid pasting it into a chat session):\n",
    );
    for (const u of unresolved) {
      process.stdout.write(`  - "${u.name}" (${u.reason})\n`);
    }
    process.stdout.write(
      "Add entries for these to an --overrides JSON file (name -> E.164 number) and re-run.\n\n",
    );
  }

  if (args["dry-run"]) {
    log.info("import: --dry-run set, nothing written");
    return;
  }

  // ── DB-backed phase ──────────────────────────────────────────────────────
  const handle = connect(config.databaseUrl);
  try {
    const organization = await getOrganization(
      handle.db,
      config.organizationSlug,
    );
    if (!organization) {
      log.warn(
        "import: no organization seeded (pnpm seed:org) — messages will still " +
          "import, but directory profiles and third-party fact extraction are skipped",
      );
    }

    let chatId: Jid;
    if (args["chat-label"]) {
      if (!organization) {
        usageError(
          "--chat-label requires a seeded organization; use --chat <jid> instead",
        );
      }
      const target = await resolveGroupTargetByLabel(
        handle.db,
        organization.id,
        args["chat-label"],
        log,
      );
      if (!target.ok) {
        usageError(
          `--chat-label "${args["chat-label"]}" ${
            target.reason === "ambiguous"
              ? "matched more than one group"
              : "matched no configured group"
          }`,
        );
      }
      chatId = target.group.jid;
    } else {
      chatId = toJid(args.chat as string);
    }
    const isGroup = chatId.endsWith("@g.us");

    // "Who is who" — a directory profile per resolved sender, so third-party
    // fact extraction below (`resolvePersonTargetByName`) can find them.
    if (organization) {
      for (const [, resolved] of resolvedBySenderName) {
        await upsertMemberProfile(
          handle.db,
          {
            organizationId: organization.id,
            contactJid: resolved.jid,
            displayName: resolved.displayName,
            domainId: null,
          },
          log,
        );
      }
    }

    // Build every resolvable, non-system historical message up front, then
    // insert in one batched call — see `historical-message.ts`'s header on
    // why one-row-at-a-time round trips were the actual bottleneck here.
    let skippedUnresolved = 0;
    let skippedSystem = 0;
    const candidates: (HistoricalMessageInput & {
      readonly senderJid: Jid;
      readonly text: string;
      readonly sentAt: Date;
    })[] = [];

    for (const line of bounded) {
      if (line.senderName === null) {
        skippedSystem++;
        continue;
      }
      const resolved = resolvedBySenderName.get(line.senderName);
      if (!resolved) {
        skippedUnresolved++;
        continue;
      }
      const providerMessageId = syntheticMessageId(
        chatId,
        resolved.jid,
        line.sentAt,
        line.text,
      );
      candidates.push({
        chatId,
        senderJid: resolved.jid,
        senderName: resolved.displayName,
        isGroup,
        kind: inferKind(line.text),
        text: line.text,
        sentAt: line.sentAt,
        providerMessageId,
      });
    }

    log.info(
      { candidateCount: candidates.length },
      "import: inserting historical messages in batches",
    );
    const insertedIds = await insertHistoricalMessagesBatch(
      handle.db,
      candidates,
      "whatsapp-export-import",
    );
    const inserted = candidates
      .map((c) => {
        const id = insertedIds.get(c.providerMessageId);
        return id
          ? { id, senderJid: c.senderJid, text: c.text, sentAt: c.sentAt }
          : null;
      })
      .filter(
        (
          row,
        ): row is {
          id: string;
          senderJid: Jid;
          text: string;
          sentAt: Date;
        } => row !== null,
      );
    const skippedDuplicate = candidates.length - inserted.length;

    log.info(
      {
        inserted: inserted.length,
        skippedUnresolved,
        skippedSystem,
        skippedDuplicate,
      },
      "import: message backfill done",
    );

    if (args["skip-profiles"] || inserted.length === 0) {
      log.info("import: skipping memory-extraction pass");
      return;
    }
    if (config.model.openaiApiKey.length === 0) {
      log.warn(
        "import: OPENAI_API_KEY not set — skipping memory-extraction pass entirely",
      );
      return;
    }

    log.info(
      { messageCount: inserted.length, model: config.model.cheap, concurrency },
      "import: starting memory-extraction pass over newly-inserted messages",
    );
    const embedder = createOpenAiEmbedder(
      { apiKey: config.model.openaiApiKey },
      { log },
    );
    const configuredGroupJids = organization
      ? new Set(
          (await getChapterGroups(handle.db, organization.id, log)).keys(),
        )
      : new Set<string>();

    let processed = 0;
    let extracted = 0;
    await mapWithConcurrency(inserted, concurrency, async (row) => {
      const outcome = await extractMemoriesFromTurn(
        handle.db,
        { apiKey: config.model.openaiApiKey, model: config.model.cheap },
        { log, embedder },
        {
          senderJid: row.senderJid,
          isGroup,
          chatId,
          sourceMessageId: row.id,
          messageText: row.text,
          observedAt: row.sentAt,
          turn: deriveTurnScope({ chatId, isGroup, configuredGroupJids }),
          organizationId: organization?.id ?? null,
        },
      );
      processed++;
      extracted +=
        outcome.replaced.length > 0 || outcome.kept.length > 0 ? 1 : 0;
      if (processed % 100 === 0) {
        log.info(
          { processed, total: inserted.length },
          "import: extraction progress",
        );
      }
    });

    log.info({ processed }, "import: extraction pass done");
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
});
