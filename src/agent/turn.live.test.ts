/**
 * `runTurn`'s full orchestration, against a real Postgres (context lookup +
 * the confirmation pre-check both touch real tables — same reasoning as the
 * other `agent/*.live.test.ts` files) but the *fake* rocky-proxy session
 * (`fake/index.ts`) — no real `claude` CLI, no `ANTHROPIC_API_KEY` needed
 * for the main model call. Scenarios here deliberately have no open
 * `pending_confirmations` row, so `checkPendingConfirmation` short-circuits
 * before ever calling the classifier, which — unlike the main session — does
 * need a real Anthropic API key this test suite doesn't assume is present.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RockyEvent } from "@rocky-proxy/sdk";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { contacts, organizations } from "../db/schema.js";
import { createLogger } from "../lib/logger.js";
import { toJid } from "../transport/jid.js";
import { createFakeRockySession } from "./fake/index.js";
import { runTurn, type RunTurnDeps } from "./turn.js";
import type { AgentTurnInput } from "./types.js";

const config = loadConfig();
let handle: DbHandle;
let organizationId: string;

const jids = {
  cleanReply: toJid("919876500041@s.whatsapp.net"),
  noText: toJid("919876500042@s.whatsapp.net"),
} as const;

const log = createLogger({ level: "silent", pretty: false });

function baseDeps(sessionFactory: RunTurnDeps["sessionFactory"]): RunTurnDeps {
  return {
    db: handle.db,
    clock: () => new Date(),
    log,
    sessionFactory,
    organizationId,
    pipedream: null, // no third-party app tools exercised in these scenarios
    mintPipedreamToken: () => {
      throw new Error(
        "mintPipedreamToken should never be called: pipedream is null",
      );
    },
    // Not under test here — mcpAccountSource's own construction and
    // behavior are covered by `tools/pipedream/account-source.test.ts`.
    mcpAccountSource: null,
    defaultCountry: "IN",
    mainModel: "claude-sonnet-5",
    provider: "claude-cli",
    confirmationClassifier: {
      apiKey: "unused-in-these-scenarios",
      model: "claude-haiku-4-5-20251001",
    },
    dryRun: false,
    // Not under test here — no scenario in this file grants
    // ask_chat_history with a real send in mind.
    whatsapp: null,
    attachmentStore: null,
    embedder: null,
    // Not under test here — this file's own live test suite for voice-note
    // transcription is `handle-message.live.test.ts`. `null` means every
    // scenario reports transcription as unavailable, but no fixture scenario
    // sends a voice note, so this never gets read.
    transcriber: null,
    workspaceBaseDir: config.workspace.rootDir,
    workspaceQuotaBytes: config.workspace.quotaBytes,
    // Not under test here — this file's own live test suite is
    // `tools/browser/server.live.test.ts`.
    browserEnabled: false,
    // Not under test here — `null` is the default, inherit-ambient behavior.
    claudeConfigDir: null,
    whatsappSessionDir: ".wa-session",
    // Not under test here — this file's own live test suite is
    // `agent/exec-sandbox.live.test.ts`. No fixture scenario grants
    // `use_shell`, so this never gets read.
    brokerEncryptionKey: "",
    // Not under test here — this file's own live test suite is
    // `usage/cap.live.test.ts`. `monthlyCapUsd` unset means uncapped, so no
    // fixture scenario is ever blocked or warned by this.
    chapterTimezone: config.chapterTimezone,
    usageMonthlyCapUsd: undefined,
    usageWarnThresholdFraction: 0.8,
    multiBubbleEnabled: true,
  };
}

function turnInput(
  senderJid: (typeof jids)[keyof typeof jids],
): AgentTurnInput {
  return {
    senderJid,
    senderName: "Test Sender",
    chatId: senderJid,
    text: "hello anya",
    image: null,
    voiceNote: null,
    capabilities: new Set(),
    isCreator: false,
    group: null,
    providerMessageId: null,
    // `null` deliberately — no `messages` row exists for these fixtures, so
    // the memory extraction write path (gated on this being non-null) stays
    // a no-op here rather than failing a foreign-key insert against a row
    // that was never created.
    sourceMessageId: null,
    sentAt: new Date(),
    isGroup: false,
  };
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values(Object.values(jids).map((jid) => ({ jid })))
    .onConflictDoNothing({ target: contacts.jid });
  // Idempotent: `organizations.slug` is unique, so one interrupted run left
  // the row behind and every later run of this file died here on a duplicate
  // key — with `organizationId` then undefined, which made `afterAll` fail too
  // and gave no hint that the fix was to hand-delete a row. Same fix as
  // `handle-message.live.test.ts`.
  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: "agent-turn-live-test", name: "Agent Turn Live Test" })
    .onConflictDoUpdate({
      target: organizations.slug,
      set: { name: "Agent Turn Live Test" },
    })
    .returning();
  if (!org) throw new Error("expected an inserted organization");
  organizationId = org.id;
});

afterAll(async () => {
  await handle.db
    .delete(organizations)
    .where(eq(organizations.id, organizationId));
  await handle.close();
});

describe("runTurn", () => {
  it("accumulates text_delta events into the reply and closes the session", async () => {
    const events: RockyEvent[] = [
      { type: "text_delta", text: "Anya " },
      { type: "text_delta", text: "found three tasks." },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory, recorder } = createFakeRockySession({ events });

    const result = await runTurn(baseDeps(factory), turnInput(jids.cleanReply));

    expect(result).toEqual({
      replyText: "Anya found three tasks.",
      replySegments: ["Anya found three tasks."],
      sticker: null,
      retract: false,
      isError: false,
    });
    expect(recorder.closed).toEqual([true]);
    expect(recorder.sentInputs).toHaveLength(1);
  });

  it("splits a [[break]]-bearing reply into ordered replySegments, joined back for replyText", async () => {
    const events: RockyEvent[] = [
      { type: "text_delta", text: "First thought. [[break]] " },
      { type: "text_delta", text: "Second thought." },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    const result = await runTurn(baseDeps(factory), turnInput(jids.cleanReply));

    expect(result.replySegments).toEqual([
      "First thought.",
      "Second thought.",
    ]);
    expect(result.replyText).toBe("First thought.\n\nSecond thought.");
  });

  it("never contains the literal marker in replySegments or replyText", async () => {
    const events: RockyEvent[] = [
      { type: "text_delta", text: "one [[break]] two" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    const result = await runTurn(baseDeps(factory), turnInput(jids.cleanReply));

    expect(result.replyText).not.toContain("[[");
    for (const segment of result.replySegments ?? []) {
      expect(segment).not.toContain("[[");
    }
  });

  it("degrades to a single bubble, marker left as literal text, when multiBubbleEnabled is false", async () => {
    const events: RockyEvent[] = [
      { type: "text_delta", text: "one [[break]] two" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    const result = await runTurn(
      { ...baseDeps(factory), multiBubbleEnabled: false },
      turnInput(jids.cleanReply),
    );

    // Never taught the marker, so extraction is skipped entirely — a
    // hallucinated marker (without the instruction) is left as plain text
    // rather than silently stripped, and the reply stays one bubble.
    expect(result.replySegments).toEqual(["one [[break]] two"]);
    expect(result.replyText).toBe("one [[break]] two");
  });

  it("replySegments is null exactly when replyText is null", async () => {
    const events: RockyEvent[] = [
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    const result = await runTurn(baseDeps(factory), turnInput(jids.noText));

    expect(result.replyText).toBeNull();
    expect(result.replySegments).toBeNull();
  });

  it("returns replyText: null when the session produced no text at all", async () => {
    const events: RockyEvent[] = [
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    const result = await runTurn(baseDeps(factory), turnInput(jids.noText));

    expect(result.replyText).toBeNull();
    expect(result.isError).toBe(false);
  });

  it("marks isError when the result event reports an error", async () => {
    const events: RockyEvent[] = [
      { type: "text_delta", text: "partial" },
      { type: "result", subtype: "error", isError: true },
    ];
    const { factory } = createFakeRockySession({ events });

    const result = await runTurn(baseDeps(factory), turnInput(jids.cleanReply));

    expect(result.isError).toBe(true);
  });

  it("stops consuming events on a fatal error, but keeps text collected so far", async () => {
    const events: RockyEvent[] = [
      { type: "text_delta", text: "before the crash" },
      { type: "error", message: "transport closed", fatal: true },
      // Never reached — the loop should have broken already.
      { type: "text_delta", text: "should not appear" },
    ];
    const { factory } = createFakeRockySession({ events });

    const result = await runTurn(baseDeps(factory), turnInput(jids.cleanReply));

    expect(result.replyText).toBe("before the crash");
    expect(result.isError).toBe(true);
  });

  it("passes the session's onPermission handler through to the fake factory", async () => {
    const events: RockyEvent[] = [
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory, recorder } = createFakeRockySession({ events }, [
      {
        id: "req-1",
        kind: "tool",
        toolName: "mcp__notion__API-retrieve-a-page",
        input: {},
      },
    ]);

    await runTurn(baseDeps(factory), turnInput(jids.cleanReply));

    // No Notion capability was granted in this scenario (empty capability
    // set), so the tool isn't in allowedTools — denied, layer 2.
    expect(recorder.permissionExchanges).toHaveLength(1);
    expect(recorder.permissionExchanges[0]?.decision.behavior).toBe("deny");
  });
});
