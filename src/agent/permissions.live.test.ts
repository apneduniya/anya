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

const config = loadConfig();
const log = createLogger({ level: "silent", pretty: false });
let handle: DbHandle;
let organizationId: string;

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

const jids = {
  wrongKind: toJid("919876500031@s.whatsapp.net"),
  notAllowed: toJid("919876500032@s.whatsapp.net"),
  readAllowed: toJid("919876500033@s.whatsapp.net"),
  writeDenied: toJid("919876500034@s.whatsapp.net"),
  writeApproved: toJid("919876500035@s.whatsapp.net"),
  dryRun: toJid("919876500036@s.whatsapp.net"),
  useShellHolder: toJid("919876500037@s.whatsapp.net"),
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
    });
    const first = await handler(toolRequest(writeToolName()));
    expect(first.behavior).toBe("allow");

    // The approval itself is consumed and cannot be reused directly — but as
    // of 2026-08-22, an *identical* repeat of an action already approved and
    // executed once auto-approves rather than re-asking (see
    // `confirmation.ts`'s own header note on the real report this closes).
    const second = await handler(toolRequest(writeToolName()));
    expect(second.behavior).toBe("allow");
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
