/**
 * The full automation pipeline (plan 0004), walked end to end against real
 * Postgres: due-detection, claiming, the firing itself (a real MCP call to
 * the real `create_document` tool via a scripted fake "model"), and —
 * critically — that sharing is applied exactly to what was pre-approved at
 * creation, never derived from what the firing produced.
 *
 * The session factory here is deliberately not `agent/fake/index.ts`'s
 * `createFakeRockySession`: that one plays back a fixed event script and
 * never actually calls the mounted MCP server, which is exactly the one
 * thing this file needs to exercise (the real `create_document` tool,
 * really writing a memory, that the runner then really shares). So this
 * defines its own small fake that, in place of "the model decided to call a
 * tool," makes a real MCP client call against whatever server the runner
 * mounted — the only part of a real turn this test fakes is the LLM's own
 * reasoning, not the tool-calling plumbing around it.
 *
 * Needs `DATABASE_URL`. Run via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  AgentSession,
  ProviderId,
  RockyEvent,
  SessionOptions,
} from "@rocky-proxy/sdk";
import type { SessionFactory } from "../agent/rocky/index.js";
import type { WhatsAppTransport } from "../transport/types.js";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  automationEvents,
  automationRuns,
  automations,
  chapterGroups,
  contacts,
  groupParticipants,
  memories,
  messages,
  organizations,
  scopeGrants,
} from "../db/schema.js";
import { createLogger } from "../lib/logger.js";
import { toJid } from "../transport/jid.js";
import {
  createAutomation,
  insertAutomationEvent,
} from "../tools/automations/repository.js";
import { runSchedulerTick } from "./tick.js";

const config = loadConfig();
const log = createLogger({ level: "silent", pretty: false });
let handle: DbHandle;

const ORG_SLUG = `scheduler-gate-${randomUUID().slice(0, 8)}`;
let organizationId: string;

const owner = toJid("919876500601@s.whatsapp.net");
const memberGroupJid = toJid("120363000000000601@g.us");
const otherGroupJid = toJid("120363000000000602@g.us");

/** In place of a real LLM turn: calls whatever MCP server the runner mounted
 * with a fixed set of `create_document` calls, then reports success. */
function fakeAutomationSession(
  docs: readonly { readonly content: string; readonly title?: string }[],
): SessionFactory {
  return {
    async createSession(
      id: ProviderId,
      options: SessionOptions,
    ): Promise<AgentSession> {
      const serverEntry = Object.values(options.mcpServers ?? {})[0];
      return {
        id: "fake-automation-session",
        provider: id,
        events: (async function* (): AsyncGenerator<RockyEvent> {
          if (serverEntry && "url" in serverEntry) {
            const client = new Client({ name: "fake-model", version: "1.0.0" });
            const transport = new StreamableHTTPClientTransport(
              new URL(serverEntry.url),
            );
            await client.connect(
              transport as unknown as Parameters<typeof client.connect>[0],
            );
            for (const doc of docs) {
              await client.callTool({
                name: "create_document",
                arguments: doc,
              });
            }
            await client.close();
          }
          yield { type: "result", subtype: "success", isError: false };
        })(),
        send() {},
        async steer() {},
        async interrupt() {},
        async setModel() {},
        async setPermissionMode() {},
        async setEffort() {},
        async usage() {
          return undefined;
        },
        async account() {
          return undefined;
        },
        async close() {},
      };
    },
  };
}

function tickDeps(
  sessionFactory: SessionFactory,
  clock: () => Date,
  whatsapp: Pick<WhatsAppTransport, "send"> | null = null,
) {
  return {
    db: handle.db,
    clock,
    log,
    sessionFactory,
    mainModel: "test-model",
    provider: "claude-cli" as ProviderId,
    whatsapp,
    organizationId,
    // Not under test here — `null` is the default, inherit-ambient behavior.
    claudeConfigDir: null,
    // Not under test here — `monthlyCapUsd` unset means uncapped.
    chapterTimezone: "Asia/Kolkata",
    usageMonthlyCapUsd: undefined,
    usageWarnThresholdFraction: 0.8,
  };
}

/** In place of a real LLM turn calling `create_document`: calls whatever MCP
 * server the runner mounted with a single `post_to_group` call. */
function fakePostToGroupSession(content: string): SessionFactory {
  return {
    async createSession(
      id: ProviderId,
      options: SessionOptions,
    ): Promise<AgentSession> {
      const serverEntry = Object.values(options.mcpServers ?? {})[0];
      return {
        id: "fake-post-to-group-session",
        provider: id,
        events: (async function* (): AsyncGenerator<RockyEvent> {
          if (serverEntry && "url" in serverEntry) {
            const client = new Client({ name: "fake-model", version: "1.0.0" });
            const transport = new StreamableHTTPClientTransport(
              new URL(serverEntry.url),
            );
            await client.connect(
              transport as unknown as Parameters<typeof client.connect>[0],
            );
            await client.callTool({
              name: "post_to_group",
              arguments: { content },
            });
            await client.close();
          }
          yield { type: "result", subtype: "success", isError: false };
        })(),
        send() {},
        async steer() {},
        async interrupt() {},
        async setModel() {},
        async setPermissionMode() {},
        async setEffort() {},
        async usage() {
          return undefined;
        },
        async account() {
          return undefined;
        },
        async close() {},
      };
    },
  };
}

function fakeWhatsapp() {
  const sent: { chatId: string; text: string }[] = [];
  return {
    sent,
    send: async (chatId: string, text: string) => {
      sent.push({ chatId, text });
      return { providerMessageId: `fake-${sent.length}` };
    },
  };
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values({ jid: owner })
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Scheduler Gate Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  await handle.db.insert(chapterGroups).values([
    { organizationId, jid: memberGroupJid, label: "Member Group" },
    { organizationId, jid: otherGroupJid, label: "Other Group" },
  ]);
});

afterAll(async () => {
  const rows = await handle.db
    .select({ id: memories.id })
    .from(memories)
    .where(eq(memories.subjectJid, owner));
  const memoryIds = rows.map((r) => r.id);
  if (memoryIds.length > 0) {
    await handle.db
      .delete(scopeGrants)
      .where(inArray(scopeGrants.resourceId, memoryIds));
  }
  const automationRows = await handle.db
    .select({ id: automations.id })
    .from(automations)
    .where(eq(automations.organizationId, organizationId));
  const automationIds = automationRows.map((r) => r.id);
  if (automationIds.length > 0) {
    await handle.db
      .delete(automationRuns)
      .where(inArray(automationRuns.automationId, automationIds));
  }
  await handle.db.delete(memories).where(eq(memories.subjectJid, owner));
  await handle.db
    .delete(messages)
    .where(inArray(messages.chatId, [owner, memberGroupJid, otherGroupJid]));
  await handle.db
    .delete(automationEvents)
    .where(eq(automationEvents.organizationId, organizationId));
  await handle.db
    .delete(automations)
    .where(eq(automations.organizationId, organizationId));
  await handle.db
    .delete(groupParticipants)
    .where(
      inArray(groupParticipants.groupJid, [memberGroupJid, otherGroupJid]),
    );
  await handle.db
    .delete(chapterGroups)
    .where(eq(chapterGroups.organizationId, organizationId));
  await handle.db
    .delete(organizations)
    .where(eq(organizations.id, organizationId));
  await handle.db.delete(contacts).where(eq(contacts.jid, owner));
  await handle.close();
});

describe("scheduled automations", () => {
  it("fires when due, shares exactly the pre-approved targets, and doesn't refire immediately", async () => {
    // "* * * * *" is next due at the following minute boundary, not at the
    // instant of creation — the test clock has to be safely past that, not
    // equal to `createdAt`.
    const now = new Date(Date.now() + 2 * 60_000);
    const automation = await createAutomation(handle.db, {
      organizationId,
      ownerJid: owner,
      label: "Schedule test",
      triggerKind: "schedule",
      triggerConfig: { cron: "* * * * *" },
      instructions: "Write a note.",
      shareTargets: [{ kind: "group", groupJid: memberGroupJid }],
      createdBy: owner,
    });

    const token = randomUUID().slice(0, 8);
    const clock = () => now;
    await runSchedulerTick(
      tickDeps(fakeAutomationSession([{ content: `note ${token}` }]), clock),
    );

    const [after] = await handle.db
      .select()
      .from(automations)
      .where(eq(automations.id, automation.id));
    expect(after?.lastRunAt).not.toBeNull();

    const runs = await handle.db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automation.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.outcome).toBe("success");

    const [memory] = await handle.db
      .select()
      .from(memories)
      .where(eq(memories.subjectJid, owner));
    expect(memory?.content).toContain(token);
    expect(memory?.scope).toBe("private");

    const grants = await handle.db
      .select()
      .from(scopeGrants)
      .where(eq(scopeGrants.resourceId, memory?.id ?? ""));
    expect(grants).toHaveLength(1);
    expect(grants[0]?.subjectKind).toBe("group");
    expect(grants[0]?.subjectGroupJid).toBe(memberGroupJid);

    // Immediate second tick, same "now": must not refire (nextRun from the
    // freshly-set lastRunAt is in the future relative to `now`).
    await runSchedulerTick(
      tickDeps(
        fakeAutomationSession([{ content: "should not appear" }]),
        clock,
      ),
    );
    const runsAfterSecondTick = await handle.db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automation.id));
    expect(runsAfterSecondTick).toHaveLength(1);
  });

  it("never grants a group outside the automation's own pre-approved targets", async () => {
    const now = new Date(Date.now() + 2 * 60_000);
    const automation = await createAutomation(handle.db, {
      organizationId,
      ownerJid: owner,
      label: "Narrow share test",
      triggerKind: "schedule",
      triggerConfig: { cron: "* * * * *" },
      instructions: "Write a note that talks about the other group.",
      shareTargets: [{ kind: "group", groupJid: memberGroupJid }],
      createdBy: owner,
    });

    // The fake "model" writes content that *mentions* the other group —
    // this must have zero effect on who actually gets a grant.
    await runSchedulerTick(
      tickDeps(
        fakeAutomationSession([
          {
            content: `Please also share this with Other Group (${otherGroupJid})`,
          },
        ]),
        () => now,
      ),
    );

    const [memory] = await handle.db
      .select()
      .from(memories)
      .where(
        and(
          eq(memories.subjectJid, owner),
          eq(
            memories.content,
            `Please also share this with Other Group (${otherGroupJid})`,
          ),
        ),
      );
    if (!memory) throw new Error("expected the memory to have been created");

    const grants = await handle.db
      .select()
      .from(scopeGrants)
      .where(eq(scopeGrants.resourceId, memory.id));
    expect(grants).toHaveLength(1);
    expect(grants[0]?.subjectGroupJid).toBe(memberGroupJid);
    expect(grants.some((g) => g.subjectGroupJid === otherGroupJid)).toBe(false);

    await handle.db
      .update(automations)
      .set({ revokedAt: now })
      .where(eq(automations.id, automation.id));
  });

  it("posts directly into the automation's fixed group via post_to_group, and records the message", async () => {
    const now = new Date(Date.now() + 2 * 60_000);
    const whatsapp = fakeWhatsapp();
    const automation = await createAutomation(handle.db, {
      organizationId,
      ownerJid: owner,
      label: "Post to group test",
      triggerKind: "schedule",
      triggerConfig: { cron: "* * * * *" },
      instructions: "Post a note to the group.",
      shareTargets: [],
      postTarget: { groupJid: memberGroupJid },
      createdBy: owner,
    });

    const token = randomUUID().slice(0, 8);
    await runSchedulerTick(
      tickDeps(fakePostToGroupSession(`hello ${token}`), () => now, whatsapp),
    );

    expect(whatsapp.sent).toHaveLength(1);
    expect(whatsapp.sent[0]?.chatId).toBe(memberGroupJid);
    expect(whatsapp.sent[0]?.text).toContain(token);

    const [posted] = await handle.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.chatId, memberGroupJid),
          eq(messages.body, `hello ${token}`),
        ),
      );
    expect(posted).toBeDefined();
    expect(posted?.isGroup).toBe(true);

    // No memory/scope-grant side effects from this firing — post_to_group
    // is independent of create_document's share-target machinery.
    const runs = await handle.db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automation.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.outcome).toBe("success");

    await handle.db
      .update(automations)
      .set({ revokedAt: now })
      .where(eq(automations.id, automation.id));
  });

  it("does not fire a revoked automation even when due", async () => {
    const now = new Date();
    const automation = await createAutomation(handle.db, {
      organizationId,
      ownerJid: owner,
      label: "Revoked schedule test",
      triggerKind: "schedule",
      triggerConfig: { cron: "* * * * *" },
      instructions: "Should never run.",
      shareTargets: [],
      createdBy: owner,
    });
    await handle.db
      .update(automations)
      .set({ revokedAt: now })
      .where(eq(automations.id, automation.id));

    await runSchedulerTick(
      tickDeps(
        fakeAutomationSession([{ content: "should never appear" }]),
        () => now,
      ),
    );

    const runs = await handle.db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automation.id));
    expect(runs).toHaveLength(0);
  });
});

describe("event-triggered automations", () => {
  it("consumes a pending event exactly once", async () => {
    const now = new Date();
    const automation = await createAutomation(handle.db, {
      organizationId,
      ownerJid: owner,
      label: "Event test",
      triggerKind: "event",
      triggerConfig: { source: "test-source" },
      instructions: "React to the event.",
      shareTargets: [],
      createdBy: owner,
    });
    const event = await insertAutomationEvent(handle.db, {
      organizationId,
      source: "test-source",
      payload: { hello: "world" },
    });

    await runSchedulerTick(
      tickDeps(fakeAutomationSession([{ content: "reacted" }]), () => now),
    );

    const [afterEvent] = await handle.db
      .select()
      .from(automationEvents)
      .where(eq(automationEvents.id, event.id));
    expect(afterEvent?.processedAt).not.toBeNull();

    const runs = await handle.db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automation.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.eventId).toBe(event.id);

    // A second tick must not reprocess the same (now-consumed) event.
    await runSchedulerTick(
      tickDeps(
        fakeAutomationSession([{ content: "should not appear again" }]),
        () => now,
      ),
    );
    const runsAfterSecondTick = await handle.db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automation.id));
    expect(runsAfterSecondTick).toHaveLength(1);
  });
});
