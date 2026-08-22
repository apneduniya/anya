/**
 * `buildPermissionHandler` wraps real `pending_confirmations` queries
 * (`confirmation.ts`) — same reasoning as `confirmation.live.test.ts` for
 * needing a real Postgres. Needs `DATABASE_URL` — run manually via
 * `pnpm test:live`, never in the default `pnpm test` run.
 *
 * Each `it()` uses its own contact JID (same reasoning as
 * `confirmation.live.test.ts`) — a query keyed only by contact + tool name
 * would otherwise see another test's leftover rows.
 */
import { desc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PermissionRequest } from "@rocky-proxy/sdk";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { createLogger } from "../lib/logger.js";
import {
  contacts,
  organizations,
  pendingConfirmations,
  pipedreamConnections,
  pipedreamToolCache,
} from "../db/schema.js";
import { qualifyMcpTool } from "./capabilities.js";
import { pipedreamServerName } from "../tools/pipedream/index.js";
import { toJid } from "../transport/jid.js";
import {
  createPendingConfirmation,
  loadOpenConfirmation,
  resolveConfirmation,
} from "./confirmation.js";
import { buildPermissionHandler } from "./permissions.js";
import type { WriteAllowlistConfig } from "./write-allowlist.js";
import { WORKSPACE_MCP_SERVER_NAME } from "../tools/workspace/server.js";
import { MEMORY_MCP_SERVER_NAME } from "../tools/memory/server.js";

const config = loadConfig();
const log = createLogger({ level: "silent", pretty: false });
let handle: DbHandle;
let organizationId: string;

/** Every existing test in this file predates the write-allowlist (plan 0008
 * §4) and asserts behaviour that must hold regardless of it — so they all
 * run with it disabled, same as the real default. The allowlist's own
 * behaviour is tested separately, below, with an explicit enabled config. */
const DISABLED_WRITE_ALLOWLIST: WriteAllowlistConfig = {
  enabled: false,
  workspacePathPrefixes: [],
};

/** A real Pipedream connection + a cached read-only tool, so the
 * "unrecognised server" classify branch has something genuine to look up —
 * this file's own tests used to lean on Notion's hardcoded classifier for
 * exactly this, which no longer exists (plan 0003). A *write*-classified
 * tool needs no fixture at all: an unknown connection id or an uncached tool
 * both correctly default to "write" (ADR 0011 §4's fail-safe), so the write
 * tests below use an arbitrary connection id with nothing seeded for it. */
let readConnectionId: string;
const READ_TOOL_NAME = "list_pages";
const WRITE_TOOL_NAME = "delete_page";
function readToolName(): string {
  return qualifyMcpTool(pipedreamServerName(readConnectionId), READ_TOOL_NAME);
}
function writeToolName(): string {
  return qualifyMcpTool(
    pipedreamServerName("00000000-0000-0000-0000-000000000000"),
    WRITE_TOOL_NAME,
  );
}

const writeFileToolName = qualifyMcpTool(WORKSPACE_MCP_SERVER_NAME, "write_file");
const forgetToolName = qualifyMcpTool(MEMORY_MCP_SERVER_NAME, "forget");

const jids = {
  wrongKind: toJid("919876500031@s.whatsapp.net"),
  notAllowed: toJid("919876500032@s.whatsapp.net"),
  readAllowed: toJid("919876500033@s.whatsapp.net"),
  writeDenied: toJid("919876500034@s.whatsapp.net"),
  writeApproved: toJid("919876500035@s.whatsapp.net"),
  dryRun: toJid("919876500036@s.whatsapp.net"),
  useShellHolder: toJid("919876500037@s.whatsapp.net"),
  allowlistMatch: toJid("919876500038@s.whatsapp.net"),
  allowlistWrongPath: toJid("919876500039@s.whatsapp.net"),
  allowlistDisabled: toJid("919876500040@s.whatsapp.net"),
  allowlistSharedScope: toJid("919876500041@s.whatsapp.net"),
  allowlistNeverMemory: toJid("919876500042@s.whatsapp.net"),
  allowlistRuleThrows: toJid("919876500043@s.whatsapp.net"),
  allowlistDryRun: toJid("919876500044@s.whatsapp.net"),
  allowlistGroupAmbient: toJid("919876500045@s.whatsapp.net"),
  allowlistTraversal: toJid("919876500046@s.whatsapp.net"),
  allowlistNestedPath: toJid("919876500047@s.whatsapp.net"),
} as const;

/** Confirmations are scoped to the chat they were raised in, so the handler
 * needs one. Cross-chat isolation itself is covered in
 * `confirmation.live.test.ts`; here it is just part of the handler's identity. */
const testChat = toJid("120363000000000888@g.us");

function fixedClock(at: Date) {
  return () => at;
}

function toolRequest(toolName: string, input: unknown = {}): PermissionRequest {
  return {
    id: "req-1",
    kind: "tool",
    toolName,
    input,
    description: `call ${toolName}`,
  };
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values(Object.values(jids).map((jid) => ({ jid })))
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({
      slug: `permissions-live-test-${Date.now()}`,
      name: "Permissions Live Test",
    })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  const [connection] = await handle.db
    .insert(pipedreamConnections)
    .values({
      organizationId,
      appSlug: "test_app",
      connectorJid: jids.readAllowed,
    })
    .returning({ id: pipedreamConnections.id });
  if (!connection) throw new Error("fixture connection insert returned no row");
  readConnectionId = connection.id;

  await handle.db.insert(pipedreamToolCache).values({
    appSlug: "test_app",
    toolName: READ_TOOL_NAME,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: null,
  });
});

afterAll(async () => {
  // Fixture JIDs share numbering space with other *.live.test.ts files —
  // clean up what this file creates, not just close the handle (same
  // reasoning as confirmation.live.test.ts).
  const jidValues = Object.values(jids);
  await handle.db
    .delete(pendingConfirmations)
    .where(inArray(pendingConfirmations.contactJid, jidValues));
  await handle.db.delete(pipedreamToolCache).where(eq(pipedreamToolCache.appSlug, "test_app"));
  await handle.db
    .delete(pipedreamConnections)
    .where(eq(pipedreamConnections.organizationId, organizationId));
  await handle.db.delete(organizations).where(eq(organizations.id, organizationId));
  await handle.db.delete(contacts).where(inArray(contacts.jid, jidValues));
  await handle.close();
});

describe("buildPermissionHandler", () => {
  it("denies a request whose kind isn't 'tool'", async () => {
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.wrongKind,
      chatId: testChat,
      permittedTools: new Set([readToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    const decision = await handler({
      id: "req",
      kind: "command",
      toolName: "shell",
      input: {},
    });
    expect(decision.behavior).toBe("deny");
  });

  it("denies a tool not present in allowedTools, even a read-classified one", async () => {
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.notAllowed,
      chatId: testChat,
      permittedTools: new Set([]),
      log, // nothing allowed
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    const decision = await handler(toolRequest(readToolName()));
    expect(decision.behavior).toBe("deny");
  });

  it("allows a read-classified tool outright, no DB row created", async () => {
    const now = new Date();
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(now),
      senderJid: jids.readAllowed,
      chatId: testChat,
      permittedTools: new Set([readToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    const decision = await handler(toolRequest(readToolName()));
    expect(decision.behavior).toBe("allow");
    const open = await loadOpenConfirmation(handle.db, fixedClock(now), jids.readAllowed, testChat);
    expect(open).toBeNull();
  });

  it("denies a write-classified tool with no prior approval, and opens a pending confirmation", async () => {
    const now = new Date();
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(now),
      senderJid: jids.writeDenied,
      chatId: testChat,
      permittedTools: new Set([writeToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    const decision = await handler(toolRequest(writeToolName(), { title: "New task" }));
    expect(decision.behavior).toBe("deny");
    if (decision.behavior === "deny") {
      expect(decision.message).toContain("confirmation");
    }
    const open = await loadOpenConfirmation(handle.db, fixedClock(now), jids.writeDenied, testChat);
    // Stored qualified, not bare — plan 0003 §5 edge case 6: two Pipedream
    // connections can share a bare tool name, and keying on the bare name
    // would let an approval for one silently unlock the other.
    expect(open?.toolName).toBe(writeToolName());
  });

  it("allows a write-classified tool once approved, and consumes the approval", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.writeApproved,
      chatId: testChat,
      toolName: writeToolName(),
      description: "create a task",
      inputSnapshot: {},
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.writeApproved,
      testChat,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");

    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(now),
      senderJid: jids.writeApproved,
      chatId: testChat,
      permittedTools: new Set([writeToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    const first = await handler(toolRequest(writeToolName()));
    expect(first.behavior).toBe("allow");

    // The approval itself is consumed and cannot be reused directly — but as
    // of 2026-08-22, an *identical* repeat of an action already approved and
    // executed once auto-approves rather than re-asking (see
    // `confirmation.ts`'s own header note on the real report this closes).
    const second = await handler(toolRequest(writeToolName()));
    expect(second.behavior).toBe("allow");

    // The audit trail: the real human approval is "consumed" (plan 0008
    // §5 — deliberately distinct from an auto-allow, never relabelled).
    // The repeat is its own fresh row, "auto_allowed" (not "consumed" —
    // that used to be the same value and collapsed "a human said yes right
    // now" with "this skipped asking" into one indistinguishable state).
    const rows = await handle.db.query.pendingConfirmations.findMany({
      where: eq(pendingConfirmations.contactJid, jids.writeApproved),
      orderBy: [desc(pendingConfirmations.createdAt)],
    });
    const resolvedStates = rows.map((r) => r.resolvedAs);
    expect(resolvedStates).toContain("consumed");
    expect(resolvedStates).toContain("auto_allowed");

    // A *third*, *fourth*, ... identical repeat must keep working off the
    // second call's own "auto_allowed" row, not just off the original
    // "consumed" one — plan 0008 §5's own reasoning for why the repeat-check
    // treats both states as equally strong proof the action already ran.
    const third = await handler(toolRequest(writeToolName()));
    expect(third.behavior).toBe("allow");
    const fourth = await handler(toolRequest(writeToolName()));
    expect(fourth.behavior).toBe("allow");
  });

  it("asks fresh, rather than auto-approving, when a *different* action follows an approved one", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.writeApproved,
      chatId: testChat,
      toolName: writeToolName(),
      description: "create a task",
      inputSnapshot: { title: "Task A" },
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.writeApproved,
      testChat,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");

    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(now),
      senderJid: jids.writeApproved,
      chatId: testChat,
      permittedTools: new Set([writeToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    const first = await handler(toolRequest(writeToolName(), { title: "Task A" }));
    expect(first.behavior).toBe("allow");

    // A genuinely different action (different arguments) must never be
    // treated as a repeat of the first, no matter how recently it followed.
    const second = await handler(toolRequest(writeToolName(), { title: "Task B" }));
    expect(second.behavior).toBe("deny");
  });

  it("auto-approves a repeat only up to the most recent decline for that exact action", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.writeApproved,
      chatId: testChat,
      toolName: writeToolName(),
      description: "create a task",
      inputSnapshot: { title: "Task A" },
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.writeApproved,
      testChat,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");

    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(now),
      senderJid: jids.writeApproved,
      chatId: testChat,
      permittedTools: new Set([writeToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    const first = await handler(toolRequest(writeToolName(), { title: "Task A" }));
    expect(first.behavior).toBe("allow");

    // A later, separately-raised-and-declined attempt at the identical
    // action must stop the auto-approval streak — a "no" is never silently
    // overridden by an older "yes" to the same thing.
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.writeApproved,
      chatId: testChat,
      toolName: writeToolName(),
      description: "create a task",
      inputSnapshot: { title: "Task A" },
    });
    const reopened = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.writeApproved,
      testChat,
    );
    if (!reopened) throw new Error("expected a re-opened confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), reopened.id, "declined");

    const third = await handler(toolRequest(writeToolName(), { title: "Task A" }));
    expect(third.behavior).toBe("deny");
  });

  it("denies (and expires the stale approval) when a confirmed call's arguments don't match what was reviewed", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.writeApproved,
      chatId: testChat,
      toolName: writeToolName(),
      description: "share the venue note with Rahul",
      inputSnapshot: { memoryId: "real-id-abc", reason: "shared as reviewed" },
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.writeApproved,
      testChat,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");

    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(now),
      senderJid: jids.writeApproved,
      chatId: testChat,
      permittedTools: new Set([writeToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });

    // A different `memoryId` from what was actually reviewed — the exact
    // shape of the real 2026-08-14 failure (a model reconstructing a
    // confirmed write's arguments from chat history rather than replaying
    // the originally-reviewed call).
    const mismatched = await handler(
      toolRequest(writeToolName(), {
        memoryId: "wrong-reconstructed-id",
        reason: "shared as reviewed",
      }),
    );
    expect(mismatched.behavior).toBe("deny");

    // The stale approval must not still be sitting there usable by some
    // later, still-different call either — "mismatched" (not "consumed":
    // the reviewed action never actually ran, so it must not read as proof
    // one did — see `confirmationResolutionEnum`'s own doc comment;
    // not "expired": that means "nobody replied in time," a different fact).
    const stillApproved = await handle.db.query.pendingConfirmations.findFirst({
      where: eq(pendingConfirmations.id, open.id),
    });
    expect(stillApproved?.resolvedAs).toBe("mismatched");

    // A call with the CORRECT, matching arguments — after the mismatch was
    // rejected — must go through the normal ask-again path, not be treated
    // as somehow already covered. This is the exact case
    // `loadRecentResolvedConfirmations`'s repeat-check must NOT satisfy: the
    // row above is "mismatched", not "consumed", so it isn't read as
    // evidence this action already ran.
    const correct = await handler(
      toolRequest(writeToolName(), {
        memoryId: "real-id-abc",
        reason: "shared as reviewed",
      }),
    );
    expect(correct.behavior).toBe("deny");
  });

  it("allows a confirmed call through even when its free-text reason is reworded, as long as the actual target matches", async () => {
    // The exact real failure mode 2026-08-14: a model composes `reason`
    // fresh each call rather than quoting it back verbatim, and an earlier
    // version of this check treated ANY difference — including a reworded
    // reason — as a mismatch, rejecting a correctly-targeted retry twice in
    // a row live. `reason` is descriptive-only everywhere in this codebase
    // (forget/share/grant_role all take one); it must never gate this check.
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.writeApproved,
      chatId: testChat,
      toolName: writeToolName(),
      description: "share the sponsor booth note with Rahul and Ananya",
      inputSnapshot: {
        memoryId: "real-id-xyz",
        reason: "Priya asked to share her sponsor booth note",
      },
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.writeApproved,
      testChat,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");

    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(now),
      senderJid: jids.writeApproved,
      chatId: testChat,
      permittedTools: new Set([writeToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });

    const decision = await handler(
      toolRequest(writeToolName(), {
        memoryId: "real-id-xyz",
        // Same target, differently-worded explanation.
        reason: "sharing the sponsor booth coordination fact as requested",
      }),
    );
    expect(decision.behavior).toBe("allow");
  });

  it("allows a confirmed call through even when its free-text label is reworded, as long as the actual target matches", async () => {
    // The exact real failure mode 2026-08-20, `create_automation`'s own
    // `label`: since every turn is a fresh session with no persisted memory
    // of the exact string it typed into a prior tool call, the model
    // re-composes `label` from scratch on retry rather than quoting itself
    // verbatim — observed live drifting between attempts (gaining a version
    // suffix) and looping a real confirmation forever. `label` is purely a
    // human-facing display string everywhere it's used; it must never gate
    // this check, same reasoning as `reason` above.
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.writeApproved,
      chatId: testChat,
      toolName: writeToolName(),
      description: 'set up a one-time automation, label "Scheduling ping"',
      inputSnapshot: {
        label: "Scheduling ping",
        trigger: { kind: "once", at: "2026-08-20T10:30:00.000Z" },
      },
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.writeApproved,
      testChat,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");

    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(now),
      senderJid: jids.writeApproved,
      chatId: testChat,
      permittedTools: new Set([writeToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });

    const decision = await handler(
      toolRequest(writeToolName(), {
        // Same target, differently-worded label.
        label: "Scheduling ping v2",
        trigger: { kind: "once", at: "2026-08-20T10:30:00.000Z" },
      }),
    );
    expect(decision.behavior).toBe("allow");
  });

  it("dry run denies a write-classified tool without ever creating a pending_confirmations row", async () => {
    const now = new Date();
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(now),
      senderJid: jids.dryRun,
      chatId: testChat,
      permittedTools: new Set([writeToolName()]),
      log,
      dryRun: true,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    const before = await handle.db
      .select()
      .from(pendingConfirmations)
      .where(eq(pendingConfirmations.contactJid, jids.dryRun));

    const decision = await handler(toolRequest(writeToolName()));
    expect(decision.behavior).toBe("deny");
    if (decision.behavior === "deny") {
      expect(decision.message).toContain("Dry run");
    }

    const after = await handle.db
      .select()
      .from(pendingConfirmations)
      .where(eq(pendingConfirmations.contactJid, jids.dryRun));
    expect(after.length).toBe(before.length);
  });
});

describe("the handler fails closed (layer 3 is the only thing below it)", () => {
  it("denies a built-in tool, which is present in every session and permitted by nothing", async () => {
    // Not hypothetical. Rocky passes no `--tools`, so `Bash` is live in every
    // session on the deployment host; this deny is what stops it.
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.notAllowed,
      chatId: testChat,
      permittedTools: new Set([readToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    for (const builtin of ["Bash", "Write", "Edit", "Read"]) {
      const decision = await handler(toolRequest(builtin));
      expect(decision.behavior).toBe("deny");
    }
  });

  /**
   * The positive path, missing until 2026-08-22: every other test naming
   * `Bash` in this file covers it *absent* from `permittedTools` (denied
   * because nothing permits it at all). None had exercised the shape a real
   * `use_shell` turn actually produces — `Bash` present in `permittedTools`,
   * which is exactly the state `AGENTS.md` once described a real sandboxed
   * command reaching with no confirmation raised. That observation's root
   * cause turned out to be a CLI-level bypass (`checkClaudePermissionMode`'s
   * own finding — an unsafe ambient identity sends zero `control_request`
   * frames for anything, sandbox or not) rather than anything in this file.
   * This test is what that correction rests on: proof that `decide()`
   * itself, when actually invoked, classifies `Bash` "write" and gates it
   * exactly like any other write tool — not a claim that the CLI always
   * invokes it, which stays `checkClaudePermissionMode`'s job.
   */
  it("classifies Bash as write and opens a real confirmation when the caller actually holds it", async () => {
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.useShellHolder,
      chatId: testChat,
      // The shape `turn.ts` produces for a `use_shell` turn: `Bash` present in
      // `permittedTools`, and — this is the property under test — never in
      // the SDK's separate pre-approved list, since `permissions.ts` has no
      // visibility into that list at all; only `permittedTools` reaches here.
      permittedTools: new Set(["Bash"]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });

    const decision = await handler(toolRequest("Bash", { command: "uname -a" }));

    expect(decision.behavior).toBe("deny");
    if (decision.behavior === "deny") {
      expect(decision.message).toContain("requires explicit confirmation");
    }

    const [row] = await handle.db
      .select({
        toolName: pendingConfirmations.toolName,
        inputSnapshot: pendingConfirmations.inputSnapshot,
      })
      .from(pendingConfirmations)
      .where(eq(pendingConfirmations.contactJid, jids.useShellHolder))
      .orderBy(desc(pendingConfirmations.createdAt))
      .limit(1);

    expect(row?.toolName).toBe("Bash");
    expect(row?.inputSnapshot).toEqual({ command: "uname -a" });
  });

  it("denies rather than throws when the database is unreachable", async () => {
    // A write-classified call has to touch `pending_confirmations`. If that
    // throws, the CLI receives a control_response of subtype `error`, and what
    // it does with that is undocumented — so the handler must resolve the
    // ambiguity itself and deny.
    const broken = {
      transaction: () => {
        throw new Error("simulated: connection terminated unexpectedly");
      },
      select: () => {
        throw new Error("simulated: connection terminated unexpectedly");
      },
    } as unknown as typeof handle.db;

    const handler = buildPermissionHandler({
      db: broken,
      clock: fixedClock(new Date()),
      senderJid: jids.writeDenied,
      chatId: testChat,
      permittedTools: new Set([writeToolName()]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });
    const decision = await handler(toolRequest(writeToolName()));
    expect(decision.behavior).toBe("deny");
    expect(decision.behavior === "deny" ? decision.message : "").toMatch(
      /could not verify permission/i,
    );
  });
});

describe("the confirmation row is readable after the fact", () => {
  it("records human-relevant arguments in the description, but redacts internal id fields", async () => {
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.writeDenied,
      chatId: testChat,
      permittedTools: new Set(["mcp__memory__share"]),
      log,
      dryRun: false,
      writeAllowlist: DISABLED_WRITE_ALLOWLIST,
      workspaceAmbientScope: null,
    });

    await handler({
      id: "req-desc",
      kind: "tool",
      toolName: "mcp__memory__share",
      input: {
        memoryId: "abc-123",
        reason: "asked in the group",
        // Nested, so deliberately omitted from the summary — the full arguments
        // are already kept verbatim in `input_snapshot`.
        target: { kind: "group", label: "Design" },
      },
    });

    const [row] = await handle.db
      .select({
        description: pendingConfirmations.description,
        inputSnapshot: pendingConfirmations.inputSnapshot,
      })
      .from(pendingConfirmations)
      .where(eq(pendingConfirmations.contactJid, jids.writeDenied))
      .orderBy(desc(pendingConfirmations.createdAt))
      .limit(1);

    // A real row from a live share read `use the tool "Share"` — true, and
    // useless for answering "what was approved" after an incident.
    expect(row?.description).toContain("reason=asked in the group");

    // `memoryId` is a `...Id`-shaped internal reference — never rendered into
    // the description a model reads and might echo back to a human (a real
    // observed failure, 2026-08-14: the model quoted a shortened, wrong copy
    // of one straight into its reply). Redacted here, but not lost: the full,
    // exact value still lives in `inputSnapshot` for anything that actually
    // needs it.
    expect(row?.description).not.toContain("memoryId");
    expect(row?.description).not.toContain("abc-123");
    expect((row?.inputSnapshot as { memoryId?: string } | null)?.memoryId).toBe("abc-123");
  });
});

// Plan 0008 §4 — deterministic pre-approval for a write-classified tool
// call, decided by an operator ahead of time, never a runtime model
// judgment. See `write-allowlist.ts`'s own header for the full design and
// for why exactly one rule exists today.
describe("write-allowlist (plan 0008 §4)", () => {
  it("auto-allows write_file under an allowed prefix when the feature is enabled", async () => {
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistMatch,
      chatId: testChat,
      permittedTools: new Set([writeFileToolName]),
      log,
      dryRun: false,
      writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
      workspaceAmbientScope: { kind: "private", ownerJid: jids.allowlistMatch },
    });

    const decision = await handler(
      toolRequest(writeFileToolName, { path: "scratch/notes.md", content: "hello" }),
    );
    expect(decision.behavior).toBe("allow");

    // No live "awaiting reply" row was ever opened — the audit trail is a
    // single, already-terminal "auto_allowed" row, same shape as an
    // auto-approved repeat (plan 0008 §5).
    const rows = await handle.db.query.pendingConfirmations.findMany({
      where: eq(pendingConfirmations.contactJid, jids.allowlistMatch),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.resolvedAs).toBe("auto_allowed");
    expect(rows[0]?.resolvedAt).not.toBeNull();
    expect(rows[0]?.description).toContain("write-allowlist rule");
  });

  it("still asks a human when the path isn't under an allowed prefix, even with the feature enabled", async () => {
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistWrongPath,
      chatId: testChat,
      permittedTools: new Set([writeFileToolName]),
      log,
      dryRun: false,
      writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
      // Private, so the path mismatch is the only thing under test here —
      // not conflated with the (also-denying) ambient-scope check.
      workspaceAmbientScope: { kind: "private", ownerJid: jids.allowlistWrongPath },
    });

    // The real production decline this rule is deliberately narrow enough
    // not to reopen (plan 0008 §2.1) — a `reports/` path, not `scratch/`.
    const decision = await handler(
      toolRequest(writeFileToolName, {
        path: "reports/q3.md",
        content: "draft",
      }),
    );
    expect(decision.behavior).toBe("deny");

    const rows = await handle.db.query.pendingConfirmations.findMany({
      where: eq(pendingConfirmations.contactJid, jids.allowlistWrongPath),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.resolvedAs).toBeNull(); // a real, still-open ask
  });

  it("never auto-allows anything when the feature is disabled — the real default", async () => {
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistDisabled,
      chatId: testChat,
      permittedTools: new Set([writeFileToolName]),
      log,
      dryRun: false,
      writeAllowlist: { enabled: false, workspacePathPrefixes: ["scratch/"] },
      // Private — isolates the flag itself as the reason for denial, not the
      // (also-denying) ambient-scope check.
      workspaceAmbientScope: { kind: "private", ownerJid: jids.allowlistDisabled },
    });

    // Same path that would match if enabled — proves the flag itself gates
    // this, not just the prefix list being empty.
    const decision = await handler(
      toolRequest(writeFileToolName, { path: "scratch/notes.md", content: "hello" }),
    );
    expect(decision.behavior).toBe("deny");
  });

  it("never auto-allows a write_file call that also targets a different (shared) workspace scope", async () => {
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistSharedScope,
      chatId: testChat,
      permittedTools: new Set([writeFileToolName]),
      log,
      dryRun: false,
      writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
      // Private — isolates the call's own explicit `scope` argument as the
      // reason for denial, distinct from the ambient-scope check exercised
      // by the group-chat test below.
      workspaceAmbientScope: { kind: "private", ownerJid: jids.allowlistSharedScope },
    });

    // An allowed path, but a targeted `scope` — this file's own header names
    // this as the one condition that must never match, regardless of path,
    // since it reaches a workspace other than the caller's own ambient one.
    const decision = await handler(
      toolRequest(writeFileToolName, {
        path: "scratch/notes.md",
        content: "hello",
        scope: { kind: "group", label: "Design" },
      }),
    );
    expect(decision.behavior).toBe("deny");
  });

  it("never auto-allows a memory tool, even with the feature enabled and a matching-shaped path field", async () => {
    // Plan 0008's own explicit carve-out: scope, capability, and memory
    // changes stay human-only, unconditionally — not because no rule
    // happens to be written for them today, but because `write-allowlist.ts`
    // structurally cannot match any server other than the one rule it
    // defines. This sends `forget` a `path`-shaped argument on purpose, to
    // prove the match is keyed on (server, tool), not on argument shape
    // alone — a loose matcher could otherwise accidentally fire here.
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistNeverMemory,
      chatId: testChat,
      permittedTools: new Set([forgetToolName]),
      log,
      dryRun: false,
      writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
      workspaceAmbientScope: null,
    });

    const decision = await handler(
      toolRequest(forgetToolName, { path: "scratch/notes.md", memoryId: "m-1" }),
    );
    expect(decision.behavior).toBe("deny");
  });

  it("fails toward asking a human, never toward allowing, on malformed input the rule can't match", async () => {
    // `checkWriteAllowlist` also catches a thrown `matches()` and treats it
    // as "no match" (`write-allowlist.ts`'s own fail-safe) — not exercised
    // here, since `isWriteFileWithoutScope` is written defensively enough
    // that a non-string `path` returns `false` rather than throwing, and
    // there's no realistic way to make the actual catch branch fire through
    // the public tool interface (matching `tool-classification.ts`'s own
    // "unreachable in practice, safe fallback costs nothing either way"
    // posture for an analogous case). What this test does verify: malformed
    // input degrades to "ask a human" the same way a real throw would.
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistRuleThrows,
      chatId: testChat,
      permittedTools: new Set([writeFileToolName]),
      log,
      dryRun: false,
      writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
      // Private — isolates the malformed `path` as the reason for denial.
      workspaceAmbientScope: { kind: "private", ownerJid: jids.allowlistRuleThrows },
    });

    const decision = await handler(
      toolRequest(writeFileToolName, { path: { not: "a string" }, content: "x" }),
    );
    expect(decision.behavior).toBe("deny");
  });

  it("dry run still wins over a matching allowlist rule — plan 0008 §4.4 scenario 9", async () => {
    // `decide()`'s `dryRun` guard runs before the allowlist check is ever
    // reached, so a call that would otherwise auto-allow is still denied
    // with the ordinary dry-run message, and never gets an "auto_allowed"
    // audit row it didn't earn.
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistDryRun,
      chatId: testChat,
      permittedTools: new Set([writeFileToolName]),
      log,
      dryRun: true,
      writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
      // Private — proves dry-run wins even when every *other* gate would
      // otherwise have allowed this call.
      workspaceAmbientScope: { kind: "private", ownerJid: jids.allowlistDryRun },
    });

    const decision = await handler(
      toolRequest(writeFileToolName, { path: "scratch/notes.md", content: "hello" }),
    );
    expect(decision.behavior).toBe("deny");
    expect(decision.behavior === "deny" ? decision.message : "").toContain("Dry run");

    const rows = await handle.db.query.pendingConfirmations.findMany({
      where: eq(pendingConfirmations.contactJid, jids.allowlistDryRun),
    });
    expect(rows).toHaveLength(0);
  });

  // The two tests below reproduce real, verified gaps found in adversarial
  // review the same day this shipped — see `write-allowlist.ts`'s own
  // header for the full writeup. Both are reachable with no crafted input,
  // just an ordinary call, once the (opt-in) feature is enabled.

  it("never auto-allows in a group chat's ambient shared workspace, even with an allowed path and no explicit scope argument", async () => {
    // The bug this reproduces: `write_file` with no `scope` argument
    // defaults to the turn's *ambient* workspace (`workspace/scope.ts`'s
    // `ambientWorkspaceScope`), which is the group's own *shared* one for
    // any turn that started in a group chat. The original implementation
    // only ever checked whether the call's own `scope` argument was
    // present — it never asked what an *omitted* one actually defaults to
    // — so this exact call used to auto-allow into a workspace every group
    // member can read.
    const groupJid = toJid("120363000000000999@g.us");
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistGroupAmbient,
      chatId: testChat,
      permittedTools: new Set([writeFileToolName]),
      log,
      dryRun: false,
      writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
      workspaceAmbientScope: { kind: "group", groupJid },
    });

    // No `scope` argument at all — the ordinary, simplest form of the call.
    const decision = await handler(
      toolRequest(writeFileToolName, { path: "scratch/notes.md", content: "hello" }),
    );
    expect(decision.behavior).toBe("deny");

    const rows = await handle.db.query.pendingConfirmations.findMany({
      where: eq(pendingConfirmations.contactJid, jids.allowlistGroupAmbient),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.resolvedAs).toBeNull(); // a real, still-open ask — never auto-allowed
  });

  it("never auto-allows a path that traverses out of the allowed prefix via .. segments, even though it starts with the prefix as a raw string", async () => {
    // The bug this reproduces: the original matcher checked
    // `path.startsWith(prefix)` on the *raw*, unresolved string.
    // "scratch/../notes.md" literally starts with "scratch/" as
    // characters, but resolves to a file *outside* scratch/ (though still
    // inside the workspace root, so the workspace store's own root-
    // containment check would not have caught this either — it guards a
    // different, wider boundary than this rule's own narrower one).
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistTraversal,
      chatId: testChat,
      permittedTools: new Set([writeFileToolName]),
      log,
      dryRun: false,
      writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
      workspaceAmbientScope: { kind: "private", ownerJid: jids.allowlistTraversal },
    });

    const decision = await handler(
      toolRequest(writeFileToolName, { path: "scratch/../notes.md", content: "hello" }),
    );
    expect(decision.behavior).toBe("deny");

    const rows = await handle.db.query.pendingConfirmations.findMany({
      where: eq(pendingConfirmations.contactJid, jids.allowlistTraversal),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.resolvedAs).toBeNull();
  });

  it("still auto-allows a legitimate nested path inside the allowed prefix — the fix isn't over-broad", async () => {
    // The traversal fix normalizes the path before matching; this proves
    // that normalization doesn't accidentally reject ordinary, non-
    // adversarial nested paths that happen to contain a harmless "./" or a
    // "dir/../dir/file" that never actually leaves the prefix.
    const handler = buildPermissionHandler({
      db: handle.db,
      clock: fixedClock(new Date()),
      senderJid: jids.allowlistNestedPath,
      chatId: testChat,
      permittedTools: new Set([writeFileToolName]),
      log,
      dryRun: false,
      writeAllowlist: { enabled: true, workspacePathPrefixes: ["scratch/"] },
      workspaceAmbientScope: { kind: "private", ownerJid: jids.allowlistNestedPath },
    });

    const decision = await handler(
      toolRequest(writeFileToolName, {
        path: "scratch/sub/../notes.md",
        content: "hello",
      }),
    );
    expect(decision.behavior).toBe("allow");
  });
});
