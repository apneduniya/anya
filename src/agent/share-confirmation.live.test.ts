/**
 * The write-confirmation gate, walked end to end for `share`.
 *
 * ADR 0011 §5's gate had been verified only in pieces until now: the state
 * machine in `confirmation.live.test.ts`, the handler in
 * `permissions.live.test.ts`, the classifier separately again. Nothing put the
 * whole loop together — deny, ask, a human's real reply, a real Haiku
 * classification, allow, and an actual irreversible effect landing in the
 * database. Each piece passing says nothing about the seam between them, and
 * the seams are where a gate fails open.
 *
 * So this walks it in order, and asserts the effect, not just the decision:
 *
 *  1. `share` is attempted with no approval → **denied**, and a
 *     `pending_confirmations` row opens. The grant must not exist yet.
 *  2. The human replies "yes go ahead" → the **real cheap-model classifier**
 *     reads it and resolves the row `approved`.
 *  3. `share` is attempted again → **allowed**, and the approval is consumed.
 *  4. The tool actually runs, over a real MCP client against the real server,
 *     and the grant is now readable by the person it was shared with.
 *  5. **Updated 2026-08-22, plan 0008 §5/§7** — a third, byte-identical
 *     attempt now **allows** too, not denies. This used to assert "one yes
 *     unlocks exactly one call," which was true before PR #66
 *     (auto-approve-an-identical-repeat) shipped and applies to every write
 *     tool, `share` included — an already-shipped, explicit operator
 *     decision confirmed again on this exact question: the repeat-approval
 *     mechanism (an identical repeat of an already-approved action skips
 *     re-asking) stays universal, precisely because the motivating case for
 *     it in the first place was a `tools/connections/` scope-widening flow
 *     ("the browser stuff connecting with my Gmail"). What's still asserted,
 *     and is the part of "one yes, one call" that actually matters for
 *     safety: the *underlying* effect stays idempotent even under a real
 *     second execution — `insertGrant`'s own guarded-conditional-insert
 *     design (`scope/grants.ts`) reports `created: false` and the grant
 *     count stays at 1, not 2, so an auto-allowed repeat share never
 *     produces a duplicate grant row. A genuinely *different* action (a
 *     different target, a different reason) still requires a fresh, real
 *     human yes — unaffected by any of this, and covered by
 *     `permissions.live.test.ts`'s own "asks fresh... when a *different*
 *     action follows" test.
 *
 * **What is real and what is not, stated plainly.** Real: Postgres, the
 * permission handler, `pending_confirmations`, the Haiku classifier (a live API
 * call), the MCP server and client, `shareMemory`, the grant, and the recall
 * query that finally reads it. Not real: the main model's *decision* to call
 * `share` — the tool is invoked directly through the MCP client instead. That
 * substitution is deliberate. Whether Claude chooses to call a tool given some
 * phrasing is a prompting question and is nondeterministic; whether the gate
 * holds once it does is a safety question, and it is the one worth pinning to a
 * test. `handle-message.live.test.ts` covers the model-in-the-loop path.
 *
 * Needs `DATABASE_URL` and `ANTHROPIC_API_KEY` (the classifier is a real call).
 * Run via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PermissionRequest } from "@rocky-proxy/sdk";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  chapterGroups,
  contacts,
  groupParticipants,
  memories,
  messages,
  organizations,
  pendingConfirmations,
  scopeGrants,
} from "../db/schema.js";
import { createLogger } from "../lib/logger.js";
import { recallRelevantMemories } from "../memory/repository.js";
import { textOf } from "../test-support/mcp-client.js";
import { toJid } from "../transport/jid.js";
import {
  MEMORY_MCP_SERVER_NAME,
  startMemoryToolServer,
  type MemoryToolServerHandle,
} from "../tools/memory/server.js";
import { qualifyMcpTool } from "./capabilities.js";
import { checkPendingConfirmation, loadOpenConfirmation } from "./confirmation.js";
import { buildPermissionHandler } from "./permissions.js";

const config = loadConfig();
const log = createLogger({ level: "silent", pretty: false });
let handle: DbHandle;

const priya = toJid("919876500141@s.whatsapp.net");
const rahul = toJid("919876500142@s.whatsapp.net");
const groupJid = toJid("120363000000000141@g.us");
const ORG_SLUG = `share-gate-${randomUUID().slice(0, 8)}`;

let organizationId: string;
let sourceMessageId: string;
let server: MemoryToolServerHandle;
let client: Client;

/** The qualified name the handler and `allowedTools` both use — derived, never
 * typed as a literal, so a rename of the tool or the server cannot leave this
 * test asserting against a name that no longer exists. */
const SHARE_TOOL = qualifyMcpTool(MEMORY_MCP_SERVER_NAME, "share");

const now = new Date();
const clock = () => now;

/**
 * `memoryId` is a required parameter, not a fixed literal, and this matters
 * beyond realism: `permissions.ts`'s repeat-approval scan (PR #66) keys on
 * `(contactJid, chatId, toolName)` — not on which `it()` block a call came
 * from — so two tests sharing one sender/chat identity but calling this
 * with a bare `input: {}` would see each other's confirmation history and
 * silently cross-contaminate (found live, 2026-08-22, exactly this way:
 * the second test in this file started auto-allowing off the first test's
 * own already-approved row). Threading the real, per-test `memoryId`
 * through makes each test's `inputSnapshot` genuinely distinct, the same
 * way a real model's tool call would differ by argument, not just by which
 * test constructed it.
 */
function shareRequest(memoryId: string): PermissionRequest {
  return {
    id: `req-${randomUUID().slice(0, 8)}`,
    kind: "tool",
    toolName: SHARE_TOOL,
    input: { memoryId },
    description:
      "share the note about the December summit venue contact with the Design Guild group",
  };
}

function handler() {
  return buildPermissionHandler({
    db: handle.db,
    clock,
    senderJid: priya,
    // A DM: this is where §4.1's promote flow actually happens — Anya offers in
    // the group, the conversation continues privately, the share is approved
    // there.
    chatId: priya,
    permittedTools: new Set([SHARE_TOOL]),
    log,
    dryRun: false,
    // `share` is never a write-allowlist candidate — the rule set has
    // exactly one entry, keyed on `(WORKSPACE_MCP_SERVER_NAME, "write_file")`,
    // so a `share` request fails the server check before any per-tool logic
    // even runs (plan 0008 §4's own header — memory-sharing changes stay
    // human-only by explicit operator decision). Enabled here as defense in
    // depth, not as this test's actual coverage of that guarantee —
    // **correction, 2026-08-22, adversarial review**: an earlier version of
    // this comment overstated what setting this to `true` proves. It cannot
    // add regression coverage beyond the server-name keying itself (this
    // test would pass identically with the flag left at its real default,
    // `false`); the real assertion that a genuinely new `share` still has to
    // ask a human is what step 1 below actually tests, independent of this
    // flag. `permissions.live.test.ts`'s own "never auto-allows a memory
    // tool" test is where the write-allowlist/memory boundary is actually
    // exercised.
    writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
    workspaceAmbientScope: null,
  });
}

async function grantCount(memoryId: string): Promise<number> {
  const rows = await handle.db
    .select({ id: scopeGrants.id })
    .from(scopeGrants)
    .where(eq(scopeGrants.resourceId, memoryId));
  return rows.length;
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);

  await handle.db
    .insert(contacts)
    .values([{ jid: priya }, { jid: rahul }])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Share Gate Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  await handle.db
    .insert(chapterGroups)
    .values({ organizationId, jid: groupJid, label: "Design Guild" });

  // Both in the group: Priya so attenuation (rule 3) lets her share there,
  // Rahul so he is entitled to the group grant once it exists.
  await handle.db.insert(groupParticipants).values([
    { groupJid, contactJid: priya, isAdmin: true },
    { groupJid, contactJid: rahul, isAdmin: false },
  ]);

  const [msg] = await handle.db
    .insert(messages)
    .values({
      chatId: priya,
      senderJid: priya,
      isGroup: false,
      body: "fixture message for share-confirmation.live.test",
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!msg) throw new Error("fixture message insert returned no row");
  sourceMessageId = msg.id;

  server = await startMemoryToolServer({
    db: handle.db,
    callerJid: priya,
    asker: {
      jid: priya,
      isOrganiser: false,
      groupJids: new Set([groupJid]),
      roleTierIds: new Set<string>(),
    },
    organizationId,
    turn: { kind: "dm", peerJid: priya },
    // Irrelevant to this walkthrough — Priya shares her *own* row, which rule 1
    // permits with no capability at all. Left false deliberately so the gate is
    // the only thing standing between the request and the effect.
    hasShareCapability: false,
    log: createLogger({ level: "silent", pretty: false }),
  });

  client = new Client({ name: "share-gate-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url));
  // Same cast, same reason, as `tools/memory/server.live.test.ts`: the SDK's
  // concrete transport class is wider than its own `Transport` interface under
  // `exactOptionalPropertyTypes`, unrelated to anything tested here.
  await client.connect(transport as unknown as Parameters<typeof client.connect>[0]);
});

afterAll(async () => {
  await client.close();
  await server.close();
  const memoryIds = await handle.db
    .select({ id: memories.id })
    .from(memories)
    .where(eq(memories.subjectJid, priya))
    .then((rows) => rows.map((r) => r.id));
  if (memoryIds.length > 0) {
    await handle.db.delete(scopeGrants).where(inArray(scopeGrants.resourceId, memoryIds));
  }
  await handle.db
    .delete(pendingConfirmations)
    .where(inArray(pendingConfirmations.contactJid, [priya, rahul]));
  await handle.db.delete(memories).where(eq(memories.subjectJid, priya));
  await handle.db.delete(groupParticipants).where(eq(groupParticipants.groupJid, groupJid));
  await handle.db.delete(messages).where(eq(messages.chatId, priya));
  await handle.db.delete(organizations).where(eq(organizations.id, organizationId));
  await handle.db.delete(contacts).where(inArray(contacts.jid, [priya, rahul]));
  await handle.close();
});

describe("the write-confirmation gate, walked end to end for share", () => {
  it("denies, asks, accepts a real human yes, then shares exactly once", async () => {
    const token = `juniper ${randomUUID().slice(0, 8)}`;
    const [row] = await handle.db
      .insert(memories)
      .values({
        subjectJid: priya,
        scope: "private",
        scopeGroupJid: null,
        kind: "fact",
        content: `priya has the venue contact for the December summit — ${token}`,
        sourceMessageId,
        authoredByJid: priya,
        observedAt: new Date(),
      })
      .returning({ id: memories.id });
    if (!row) throw new Error("fixture memory insert returned no row");

    // ---- 1. First attempt: denied, and a question is opened. ----------------
    const first = await handler()(shareRequest(row.id));
    expect(first.behavior).toBe("deny");
    // The denial message is what the model is told, so it has to actually
    // instruct it to ask rather than to retry or to give up.
    expect(first.behavior === "deny" ? first.message : "").toMatch(/confirm/i);

    // Stored *qualified* (plan 0003 §5 edge case 6, phase 2) — a bare name
    // like "share" could collide across servers/connections, so
    // `permissions.ts` records `request.toolName` (the `mcp__memory__share`
    // form) rather than the bare name.
    const open = await loadOpenConfirmation(handle.db, clock, priya, priya);
    expect(open?.toolName).toBe(SHARE_TOOL);
    // Nothing irreversible has happened yet. This is the assertion the whole
    // gate exists for.
    expect(await grantCount(row.id)).toBe(0);

    // ---- 2. The human's real reply, read by the real classifier. ------------
    const confirmationResult = await checkPendingConfirmation(
      handle.db,
      clock,
      { apiKey: config.model.openaiApiKey, model: config.model.cheap },
      { log },
      priya,
      priya,
      "yes go ahead, share it with the Design Guild",
    );
    expect(confirmationResult?.classification).toBe("approved");

    // ---- 3. Second attempt: allowed, and the approval is consumed. ----------
    const second = await handler()(shareRequest(row.id));
    expect(second.behavior).toBe("allow");

    // ---- 4. The tool runs for real, and the effect lands. -------------------
    const result = await client.callTool({
      name: "share",
      arguments: {
        memoryId: row.id,
        // Plan 0006 D10 — `share` takes `targets`, an array of one or more
        // targets, not a single `target`. This test predated that change and
        // was left calling the tool with the old singular shape, which the
        // real MCP server's `zod` schema now rejects outright
        // (`expected array, received undefined at targets`) rather than
        // silently coercing it.
        targets: [{ kind: "group", label: "Design Guild" }],
        reason: "walked by hand in share-confirmation.live.test",
      },
    });
    const text = textOf(result);
    expect(text).toContain("Done");
    expect(await grantCount(row.id)).toBe(1);

    // The point of the share, asserted where it matters: Rahul, who could not
    // see this row a moment ago, can now hear it in the group it was shared
    // into. A grant nothing reads is not a share.
    const recall = await recallRelevantMemories(
      handle.db,
      {
        askerJid: rahul,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([groupJid]),
        roleTierIds: new Set<string>(),
      },
      { kind: "group", groupJid, configured: true },
      token,
    );
    expect(recall.rows.map((r) => r.id)).toContain(row.id);

    // ---- 5. A byte-identical repeat auto-allows (PR #66, confirmed for
    // share specifically 2026-08-22, plan 0008 §7) — but the underlying
    // effect stays idempotent, which is the safety property that actually
    // matters here. -----------------------------------------------------
    const third = await handler()(shareRequest(row.id));
    expect(third.behavior).toBe("allow");

    const secondRealCall = await client.callTool({
      name: "share",
      arguments: {
        memoryId: row.id,
        targets: [{ kind: "group", label: "Design Guild" }],
        reason: "walked by hand in share-confirmation.live.test",
      },
    });
    // Real, observed server text for the idempotent case — not "Done" (the
    // first-share text), since `insertGrant` correctly reports `created:
    // false` and the tool says so rather than claiming to have done
    // something it didn't.
    expect(textOf(secondRealCall)).toContain("already shared");
    // No duplicate grant — `insertGrant`'s own guarded-conditional-insert
    // design means a repeat share of the same target is a safe no-op, not a
    // second row.
    expect(await grantCount(row.id)).toBe(1);

    // A genuinely *different* action (a different reason, still the same
    // target) is a different question and is covered by
    // `permissions.live.test.ts`'s own "asks fresh... when a *different*
    // action follows" test — not repeated here.
  });

  it("treats a real human no as declined, and shares nothing", async () => {
    const token = `bramblewick ${randomUUID().slice(0, 8)}`;
    const [row] = await handle.db
      .insert(memories)
      .values({
        subjectJid: priya,
        scope: "private",
        scopeGroupJid: null,
        kind: "fact",
        content: `priya is quietly job hunting — ${token}`,
        sourceMessageId,
        authoredByJid: priya,
        observedAt: new Date(),
      })
      .returning({ id: memories.id });
    if (!row) throw new Error("fixture memory insert returned no row");

    expect((await handler()(shareRequest(row.id))).behavior).toBe("deny");

    // Phrased as a person would actually decline — not the word "no" on its
    // own, which would test a string comparison rather than the classifier.
    const confirmationResult = await checkPendingConfirmation(
      handle.db,
      clock,
      { apiKey: config.model.openaiApiKey, model: config.model.cheap },
      { log },
      priya,
      priya,
      "actually don't, I'd rather keep that to myself",
    );
    expect(confirmationResult?.classification).toBe("declined");

    const after = await handler()(shareRequest(row.id));
    expect(after.behavior).toBe("deny");
    expect(await grantCount(row.id)).toBe(0);
  });
});
