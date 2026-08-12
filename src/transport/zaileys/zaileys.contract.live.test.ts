/**
 * Runs the shared WhatsAppTransport contract against a real, already-paired
 * zaileys session. Needs a valid session already present at
 * `WHATSAPP_SESSION_DIR`, plus one group Anya is actually in — the contract
 * suite's send() test posts one message there.
 *
 * That target now comes from the `chapter_groups` table, not from
 * `WHATSAPP_GROUP_JID`. ADR 0013 replaced the single-group env var with a row
 * per group, but this file was left reading the old variable, so the suite
 * gated on a config concept the architecture had already moved past — and
 * failed to even load on any deployment that had migrated (verified
 * 2026-08-12: the var was present but empty, and this was the only live file
 * that could not run).
 *
 * Skips rather than throws when it cannot run. Two independent conditions
 * gate it, and both are needed:
 *
 * 1. `WHATSAPP_LIVE_CONTRACT=true` — an explicit opt-in, because this suite's
 *    real prerequisite is a **paired phone**, which no ad-hoc run or CI job
 *    has. Without the flag the file would sit forever attempting a pairing
 *    handshake (observed 2026-08-12: it hung until killed), which is worse
 *    than the import-time throw it replaced.
 * 2. A `chapter_groups` row to post into.
 *
 * A missing session or an unseeded database is "this environment cannot run
 * this suite", not a failure of the transport.
 *
 * Never runs in the default `pnpm test`. See agents/workflows/testing.md and
 * agents/workflows/whatsapp-pairing.md.
 */
import { describe, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect } from "../../db/index.js";
import { getChapterGroups, getOrganization } from "../../identity/index.js";
import { createLogger } from "../../lib/logger.js";
import { toJid } from "../jid.js";
import { runWhatsAppTransportContract } from "../transport.contract.js";
import { createZaileysTransport } from "./index.js";

const config = loadConfig();

/**
 * Resolved before the contract runs: the first configured group for this
 * deployment's organization. `null` when no organization has been seeded or
 * it has no groups yet, which skips the suite.
 */
async function resolveTargetGroupJid(): Promise<string | null> {
  const handle = await connect(config.databaseUrl);
  try {
    const organization = await getOrganization(handle.db);
    if (!organization) return null;
    const groups = await getChapterGroups(handle.db, organization.id);
    const first = [...groups.values()][0];
    return first?.jid ?? null;
  } finally {
    await handle.close();
  }
}

/**
 * Explicit opt-in, and the reason it exists: this suite's real prerequisite
 * is a **paired phone**. Without the flag, resolving a target and calling the
 * contract makes `zaileys` sit in a pairing handshake that never completes —
 * observed 2026-08-12, the run had to be killed, which is a worse failure
 * than the import-time throw this replaced. A hang looks like a broken test;
 * a skip says what is missing.
 */
const optedIn = process.env.WHATSAPP_LIVE_CONTRACT === "true";
const targetGroupJid = optedIn ? await resolveTargetGroupJid() : null;

if (targetGroupJid === null) {
  const reason = optedIn
    ? "no chapter_groups row to post into (run `pnpm seed:org`)"
    : "set WHATSAPP_LIVE_CONTRACT=true to run it (needs a paired WhatsApp session)";
  describe.skip(`zaileys (live) — skipped: ${reason}`, () => {
    it("skipped", () => {});
  });
}

if (targetGroupJid !== null) {
  runWhatsAppTransportContract(
    "zaileys (live)",
    () =>
      createZaileysTransport(
        {
          authMethod: config.whatsapp.authMethod,
          ...(config.whatsapp.phoneNumber !== undefined
            ? { phoneNumber: config.whatsapp.phoneNumber }
            : {}),
          authStore: { kind: "file", dir: config.whatsapp.sessionDir },
          commandPrefix: config.whatsapp.commandPrefix,
        },
        // "silent" suppresses output for the contract run itself; the transport's
        // own operational logs are not the thing under test here.
        { log: createLogger({ level: "silent", pretty: false }) },
      ),
    { targetChatJid: toJid(targetGroupJid) },
  );
}
