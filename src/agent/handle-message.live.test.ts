/**
 * `handleIncomingMessage`'s full sequencing (trigger gate → access
 * resolution → runTurn → reply dispatch), against a real Postgres (same
 * reasoning as the other `agent/*.live.test.ts` files) but the fake
 * transport (`transport/fake/`) and fake rocky-proxy session
 * (`agent/fake/`) — no real WhatsApp socket, no real `claude` CLI.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RockyEvent } from "@rocky-proxy/sdk";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  contacts,
  domains,
  groupParticipants,
  memories,
  messages,
  organizations,
  pendingConfirmations,
  usageRecords,
} from "../db/schema.js";
import { createLogger } from "../lib/logger.js";
import { createFakeTransport } from "../transport/fake/index.js";
import { toJid } from "../transport/jid.js";
import type { InboundMessage } from "../transport/types.js";
import { qualifyMcpTool } from "./capabilities.js";
import { createFakeRockySession } from "./fake/index.js";
import {
  handleIncomingMessage,
  processTurnForBatch,
  type MessageHandlerDeps,
} from "./handle-message.js";
import { createMessageVolumeTracker } from "./message-volume.js";
import { createChatMessageQueue } from "./message-queue.js";
import { createMessageBatcher } from "./message-batch.js";
import { mentionOrCommandRule } from "./triggers.js";
import { createFakeTranscriber } from "../voice/index.js";
import { pipedreamServerName } from "../tools/pipedream/index.js";
import { createBrowserContextRegistry } from "../tools/browser/context-registry.js";
import { createPipedreamAccountSource } from "../tools/pipedream/account-source.js";
import {
  createConnection,
  replaceToolCache,
  setConnectionScope,
} from "../tools/pipedream/repository.js";

const config = loadConfig();
let handle: DbHandle;
let organizationId: string;

const groupJid = toJid("120363000000000000@g.us");
const outsideGroupJid = toJid("120363999999999999@g.us");
// Dedicated senders for the always-extract tests, rather than the shared
// `senderJid` below — those tests assert on real `memories` rows by
// `subjectJid`, and a dedicated sender keeps that cleanup (afterAll) from
// ever needing to reason about whether some other test also wrote a row for
// the same person.
const alwaysExtractAdmittedSenderJid = toJid("919876500097@s.whatsapp.net");
const alwaysExtractOutsideSenderJid = toJid("919876500098@s.whatsapp.net");
const senderJid = toJid("919876500051@s.whatsapp.net");
const log = createLogger({ level: "silent", pretty: false });

// One shared instance, not one per `baseDeps()` call (30+ call sites in this
// file) — `browserEnabled: false` means it's never actually acquired
// against, but each construction still spun up its own (unref'd, harmless,
// but pointless) idle-reap interval. Found in code review of the fix this
// backs.
const browserContextRegistry = createBrowserContextRegistry({
  clock: () => new Date(),
  log,
  idleTimeoutMs: 20 * 60_000,
  maxConcurrentContexts: 5,
});

const testGroup = {
  jid: groupJid,
  label: "Test Group",
  domainId: null,
  audienceTiers: [],
};

function baseDeps(
  transport: ReturnType<typeof createFakeTransport>,
  sessionFactory: MessageHandlerDeps["sessionFactory"],
  overrides: Partial<MessageHandlerDeps> = {},
  // Non-zero only for the batched-confirmation regression test below, which
  // is specifically about what happens when one turn covers several recorded
  // rows — the very thing 0/0 makes unreachable.
  batching: { debounceMs: number; maxWaitMs: number } = {
    debounceMs: 0,
    maxWaitMs: 0,
  },
): MessageHandlerDeps {
  const messageQueue = createChatMessageQueue();
  // 0/0 by default — every existing test in this file was written against
  // per-message-immediate processing, before `message-batch.ts` existed, so
  // a real debounce window would change what each of them observes (or
  // just make them slower). 0/0 forces `submit()`'s own max-wait branch to
  // fire synchronously every time (see its own doc comment), reproducing
  // exactly that pre-existing behaviour. Actual batching/debounce behavior
  // is covered by `message-batch.test.ts`, not here.
  let deps: MessageHandlerDeps;
  const messageBatcher = createMessageBatcher(batching.debounceMs, batching.maxWaitMs, (group) => {
    const last = group.at(-1);
    // `createMessageBatcher` never flushes an empty group, so this is a type
    // guard rather than a reachable branch. It logs before returning because
    // the messages in a flushed group have already been recorded by then: a
    // bare `return` would drop a turn with no trace, which is worse than the
    // TypeError the previous `!` would have thrown.
    if (!last) {
      log.error({ batchSize: group.length }, "batcher flushed an empty group — dropping the turn");
      return;
    }
    const chatId = last.message.chatId;
    void messageQueue
      .enqueue(chatId, () => processTurnForBatch(deps, group))
      .catch((err: unknown) => {
        log.error({ err, chatId }, "agent turn failed (batched flush)");
      });
  });

  deps = {
    db: handle.db,
    clock: () => new Date(),
    log,
    sessionFactory,
    transport,
    sourceVendor: "fake",
    organization: {
      id: organizationId,
      slug: "x",
      name: "X",
      timezone: "UTC",
      creatorContacts: [],
    },
    configuredGroups: new Map([[groupJid, testGroup]]),
    configuredOrganiserDmJid: null,
    configuredCreatorJids: new Set(),
    pipedream: null,
    mintPipedreamToken: () =>
      Promise.reject(new Error("mintPipedreamToken should not be called: pipedream is null")),
    mcpAccountSource: null,
    defaultCountry: "IN",
    mainModel: "claude-sonnet-5",
    provider: "claude-cli",
    confirmationClassifier: {
      apiKey: "unused",
      model: "claude-haiku-4-5-20251001",
    },
    // Reproduces exactly today's behaviour — no extra rule beyond the hard
    // trigger, so the "untriggered message is ignored" test doesn't
    // depend on a real Anthropic call. A fresh tracker per call is fine:
    // nothing here asserts on volume across multiple `baseDeps()` calls.
    groupTriggerRules: [mentionOrCommandRule],
    volumeTracker: createMessageVolumeTracker(60 * 60_000),
    messageQueue,
    messageBatcher,
    dmVolumeTracker: createMessageVolumeTracker(24 * 60 * 60_000),
    maxDmTurnsPerWindow: 60,
    dryRun: false,
    // Not under test here — this file's own live test suite is
    // `permissions.live.test.ts`. Disabled means every scenario here
    // behaves exactly as before this feature existed.
    writeAllowlist: { enabled: false, workspacePathPrefixes: [] },
    // Not under test here — every fixture message is `kind: "text"`,
    // `attachment: null`, so `captureAttachment` no-ops regardless.
    attachmentStore: null,
    embedder: null,
    // Overridable per scenario (`...overrides`) — the voice-note
    // transcription tests below pass a real `createFakeTranscriber()`.
    transcriber: null,
    workspaceBaseDir: config.workspace.rootDir,
    workspaceQuotaBytes: config.workspace.quotaBytes,
    // Not under test here — this file's own live test suite is
    // `tools/browser/server.live.test.ts`. `browserEnabled: false` means
    // this registry is constructed but never actually acquires a context.
    browserEnabled: false,
    browserContextRegistry,
    // Not under test here — `null` is the default, inherit-ambient behavior.
    claudeConfigDir: null,
    // Not under test here — this file's own live test suite is
    // `agent/rocky/index.test.ts`. Injected safe rather than left to the
    // real implementation, which reads whatever Claude Code identity is
    // actually active on the machine running this suite (found the hard
    // way, 2026-08-19: every real profile on the build machine turned out
    // to have auto-mode configured one way or another).
    checkClaudePermissionMode: () => ({
      unsafe: false,
      effectiveDir: "/fake/safe-dir",
    }),
    whatsappSessionDir: ".wa-session",
    // Not under test here — no fixture scenario grants `use_shell`.
    brokerEncryptionKey: "",
    // Not under test here — `monthlyCapUsd` unset means uncapped.
    chapterTimezone: config.chapterTimezone,
    usageMonthlyCapUsd: undefined,
    usageWarnThresholdFraction: 0.8,
    multiBubbleEnabled: true,
    // 0 by default in this fixture — deterministic, instant sends for every
    // existing test that doesn't care about pacing; the dedicated
    // multi-bubble tests override this explicitly with an injected clock.
    bubbleDelayMultiplier: 0,
    scheduleWaker: null,
    // Off by default here too, matching the real config default — the
    // dedicated always-extract tests override this explicitly.
    alwaysExtractEnabled: false,
    ...overrides,
  };
  return deps;
}

function groupMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    // Unique per call. A constant id collides with
    // `messages_chat_provider_key`, so only the first inbound message in a chat
    // was ever stored and every later one was silently treated as a redelivery
    // — which left this chat looking like an unbroken run of Anya's own
    // messages, and made the retraction tests below sweep five turns instead of
    // one.
    id: randomUUID(),
    chatId: groupJid,
    senderJid,
    senderName: "Test Sender",
    isGroup: true,
    kind: "text",
    text: "@anya hello",
    image: null,
    voiceNote: null,
    attachment: null,
    isMentioned: true,
    isCommand: false,
    mentionedJids: [],
    repliedTo: null,
    readReceiptKey: null,
    sentAt: new Date(),
    raw: {},
    ...overrides,
  };
}

/**
 * Waits until `predicate` holds, polling — for every assertion that something
 * *did* happen.
 *
 * `handleIncomingMessage` is fire-and-forget, so a test has to wait for a chain
 * it holds no handle on. That used to be a fixed 8-second sleep, which is wrong
 * in both directions at once: it makes the suite slow when the chain finishes in
 * 200ms, and it still loses the race when a network-hop database is having a bad
 * minute. Four tests failed that way in one run and passed on a re-run, which is
 * the worst possible outcome — a suite that cries wolf trains people to re-run it
 * rather than read it.
 *
 * Polling fixes both: it returns the moment the thing happens, and it tolerates a
 * slow round trip up to a ceiling far above any plausible one. On timeout it
 * fails with what it was waiting for, rather than leaving the caller to assert on
 * an empty array and report "expected 1, got 0".
 */
async function flushUntil(
  // `() => boolean | Promise<boolean>` — widened for the always-extract
  // tests below, whose predicate checks real DB state. A bare `() =>
  // boolean` signature would still "typecheck" against an async predicate
  // via structural mismatch caught by the compiler, but worth stating
  // explicitly: `if (predicate())` on an un-awaited Promise is always
  // truthy, so this must `await` the result rather than just call it.
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`flushUntil timed out after ${timeoutMs}ms waiting for: ${what}`);
}

/**
 * The fixed wait, kept **only** for assertions that something did *not* happen.
 *
 * Absence cannot be polled for — there is no moment at which "nothing will ever
 * arrive" becomes true, so the only honest option is to wait longer than the
 * chain could plausibly take and then look. Every positive assertion should use
 * `flushUntil` instead; reach for this one only when the test's whole point is
 * that the pipeline stayed silent.
 */
async function flushQuiet(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 8000));
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values({ jid: senderJid })
    .onConflictDoNothing({ target: contacts.jid });
  // Idempotent, unlike the bare insert this used to be. `organizations.slug`
  // is unique, so a single interrupted run — a timeout, a Ctrl-C, one failing
  // test taking `afterAll` down with it — left the row behind and every
  // subsequent run of this file died in `beforeAll` on a duplicate key, with
  // no way back except hand-deleting the row. A live-test file that can
  // permanently break itself is worse than one that occasionally fails.
  const [org] = await handle.db
    .insert(organizations)
    .values({
      slug: "handle-message-live-test",
      name: "Handle Message Live Test",
    })
    .onConflictDoUpdate({
      target: organizations.slug,
      set: { name: "Handle Message Live Test" },
    })
    .returning();
  if (!org) throw new Error("expected an inserted organization");
  organizationId = org.id;
});

afterAll(async () => {
  await browserContextRegistry.closeAll();
  // Real memory rows the always-extract tests may have created. Deleted
  // *before* the messages delete below — found the hard way, running this
  // suite live: `memories.source_message_id` has a real FK to `messages`,
  // so deleting messages first (the original order this was added in) threw
  // `memories_source_message_id_messages_id_fk` and skipped every cleanup
  // step after it, including `handle.close()`.
  await handle.db
    .delete(memories)
    .where(
      inArray(memories.subjectJid, [alwaysExtractAdmittedSenderJid, alwaysExtractOutsideSenderJid]),
    );
  // Messages are written by `recordInboundMessage` on every handled message
  // and now by `recordOutboundMessage` on every reply, so this file leaves
  // rows behind in two chats. They were never cleaned up — which both grew
  // the table run over run and, since these JIDs are shared numbering space
  // with other live-test files, let this file's leftovers show up in another
  // file's assertions. Ordered before the contact delete because `messages`
  // has a foreign key to it.
  await handle.db.delete(messages).where(
    inArray(messages.chatId, [
      groupJid,
      outsideGroupJid,
      senderJid,
      toJid("120363111111111111@g.us"), // the domain-scoped group below
    ]),
  );
  // Messages only — deliberately not the `contacts` row. `senderJid` here is
  // byte-for-byte the same JID `agent/turn.live.test.ts` uses, so deleting it
  // tripped that file's foreign key depending on run order. The shared
  // fixture numbering space these files use (see `vitest.live.config.ts`)
  // makes "clean up your own contacts" the wrong instinct: a contact row is
  // harmless to leave, a deleted one another file still references is not.
  await handle.db.delete(organizations).where(eq(organizations.id, organizationId));
  await handle.close();
});

describe("handleIncomingMessage", () => {
  it("ignores a message from outside the configured group and the organiser DM — never touches the session factory", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const { factory } = createFakeRockySession({ events: [] });

    handleIncomingMessage(baseDeps(transport, factory), groupMessage({ chatId: outsideGroupJid }));
    await flushQuiet();

    expect(transport.sentMessages).toEqual([]);
  });

  it("ignores an untriggered message in the configured group (no mention, no command)", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const { factory } = createFakeRockySession({ events: [] });

    handleIncomingMessage(
      baseDeps(transport, factory),
      groupMessage({ isMentioned: false, isCommand: false }),
    );
    await flushQuiet();

    expect(transport.sentMessages).toEqual([]);
  });

  // Real regression coverage for `alwaysExtract` (found missing in review —
  // the feature previously shipped with zero behavioral tests, including for
  // the admission-gate bypass these two cases exist to catch). Real OpenAI
  // credentials, same posture as `memory/extract.live.test.ts` — extraction
  // genuinely calls the classifier, not a fake.
  describe("alwaysExtract (ANYA_ALWAYS_EXTRACT_ENABLED)", () => {
    const extractionClassifier = {
      apiKey: config.model.openaiApiKey,
      model: config.model.cheap,
    };

    it("never extracts for a message that never passes the admission gate, even with the feature on", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const { factory } = createFakeRockySession({ events: [] });

      // `outsideGroupJid` is not a configured group and this is not a DM —
      // `processTurnForBatch` returns at the admission gate itself, before
      // `alwaysExtract` is ever reached. A clear, unambiguous self-report so
      // a false pass (a row appearing anyway) is unambiguous too.
      handleIncomingMessage(
        baseDeps(transport, factory, {
          alwaysExtractEnabled: true,
          confirmationClassifier: extractionClassifier,
        }),
        groupMessage({
          chatId: outsideGroupJid,
          senderJid: alwaysExtractOutsideSenderJid,
          text: "I am the sponsor-booth lead for this year's event.",
          isMentioned: false,
          isCommand: false,
        }),
      );
      await flushQuiet();

      const rows = await handle.db
        .select()
        .from(memories)
        .where(eq(memories.subjectJid, alwaysExtractOutsideSenderJid));
      expect(rows).toEqual([]);
      expect(transport.sentMessages).toEqual([]);
    });

    it("extracts a self-report from an admitted but untriggered message, and still sends no reply", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const { factory } = createFakeRockySession({ events: [] });

      handleIncomingMessage(
        baseDeps(transport, factory, {
          alwaysExtractEnabled: true,
          confirmationClassifier: extractionClassifier,
        }),
        groupMessage({
          senderJid: alwaysExtractAdmittedSenderJid,
          text: "I am the sponsor-booth lead for this year's event.",
          isMentioned: false,
          isCommand: false,
        }),
      );

      await flushUntil(async () => {
        const rows = await handle.db
          .select()
          .from(memories)
          .where(eq(memories.subjectJid, alwaysExtractAdmittedSenderJid));
        return rows.length > 0;
      }, "a memory row for the admitted, untriggered sender");

      // Still an untriggered message — the feature being on must not turn
      // it into a reply. Extraction is silent by design (memory.md).
      expect(transport.sentMessages).toEqual([]);
    });
  });

  it("runs a full turn for a triggered message and sends the reply back through transport.send", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "Anya says hi." },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(baseDeps(transport, factory), groupMessage());
    await flushUntil(() => transport.sentMessages.length >= 1, "transport.sentMessages to reach 1");

    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.text).toBe("Anya says hi.");
    expect(transport.sentMessages[0]?.chatId).toBe(groupJid);
  });

  /**
   * Regression test for a CONFIRMED bug found in code review, 2026-08-19.
   *
   * An open write-confirmation makes the *next* message from that person in
   * that chat count as their answer, regardless of the trigger pipeline —
   * that's what lets a bare "yes" in a group approve a write without anyone
   * having to @-mention Anya again. It was implemented as "no more than one
   * message has been recorded since the confirmation was raised" (`<= 1`).
   *
   * Message batching broke that bound without touching this code: a burst is
   * recorded as one `messages` row per bubble but runs as a single turn. So
   * answering with two quick bubbles ("yes", "go ahead") recorded two rows,
   * `<= 1` went false, and the confirmation was scored as "they've moved on".
   * In a group with no mention — and both soft trigger rules off by default —
   * `triggered` is false too, so the turn returned at the trigger gate: the
   * approval was silently dropped and Anya said nothing at all.
   *
   * The bound is now the number of rows this turn itself recorded, so one
   * bubble or four, the person's reply is still their reply.
   */
  it("hears a write-confirmation answer that arrives as several batched bubbles, with no mention", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const { factory } = createFakeRockySession({
      events: [
        { type: "text_delta", text: "Done." },
        { type: "result", subtype: "success", isError: false },
      ],
    });

    const [pending] = await handle.db
      .insert(pendingConfirmations)
      .values({
        contactJid: senderJid,
        chatId: groupJid,
        toolName: qualifyMcpTool("memory", "share"),
        description: "share that note with the design group",
        inputSnapshot: {},
        expiresAt: new Date(Date.now() + 10 * 60_000),
      })
      .returning({ id: pendingConfirmations.id });

    try {
      // A real debounce window, so both bubbles genuinely merge into one turn
      // — the whole point of the test. Neither bubble mentions her.
      // The window has to comfortably exceed one database round trip, not
      // just "feel like a burst": `handleIncomingMessage` awaits
      // `recordInboundMessage` *before* handing the bubble to the batcher,
      // and those two calls are serialized per chat by `messageQueue`. So the
      // real gap between the two `submit()`s is a Neon round trip (~100-300ms
      // here), and a 300ms debounce lost that race about half the time —
      // flushing bubble 1 alone and testing nothing. 3s is far above any
      // plausible round trip while still bounded by `maxWaitMs`.
      const deps = baseDeps(
        transport,
        factory,
        {},
        {
          debounceMs: 3000,
          maxWaitMs: 15_000,
        },
      );
      handleIncomingMessage(
        deps,
        groupMessage({ text: "yes", isMentioned: false, isCommand: false }),
      );
      handleIncomingMessage(
        deps,
        groupMessage({
          text: "go ahead",
          isMentioned: false,
          isCommand: false,
        }),
      );

      await flushUntil(
        () => transport.sentMessages.length >= 1,
        "a reply to the batched confirmation answer",
      );
      expect(transport.sentMessages.length).toBeGreaterThanOrEqual(1);

      // Both bubbles really were recorded — i.e. the turn genuinely saw two
      // rows and still counted them as one answer, rather than the test
      // accidentally passing because only one row ever landed.
      const recorded = await handle.db
        .select({ body: messages.body })
        .from(messages)
        .where(and(eq(messages.chatId, groupJid), inArray(messages.body, ["yes", "go ahead"])));
      expect(recorded).toHaveLength(2);
    } finally {
      if (pending)
        await handle.db.delete(pendingConfirmations).where(eq(pendingConfirmations.id, pending.id));
    }
  }, 30_000);

  describe("read receipts and the typing indicator", () => {
    const readReceiptKey = {
      remoteJid: groupJid,
      id: "3EB0FIXTURE",
      participant: senderJid,
    };

    it("marks a triggered message read, using its readReceiptKey", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const events: RockyEvent[] = [
        { type: "text_delta", text: "Anya says hi." },
        { type: "result", subtype: "success", isError: false },
      ];
      const { factory } = createFakeRockySession({ events });

      handleIncomingMessage(baseDeps(transport, factory), groupMessage({ readReceiptKey }));
      await flushUntil(() => transport.markedRead.length >= 1, "transport.markedRead to reach 1");

      expect(transport.markedRead).toEqual([readReceiptKey]);
    });

    it("does not mark an untriggered message read", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const { factory } = createFakeRockySession({ events: [] });

      handleIncomingMessage(
        baseDeps(transport, factory),
        groupMessage({
          isMentioned: false,
          isCommand: false,
          readReceiptKey,
        }),
      );
      await flushQuiet();

      expect(transport.markedRead).toEqual([]);
    });

    it("does nothing when the message carries no readReceiptKey, even when triggered", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const events: RockyEvent[] = [
        { type: "text_delta", text: "Anya says hi." },
        { type: "result", subtype: "success", isError: false },
      ];
      const { factory } = createFakeRockySession({ events });

      handleIncomingMessage(baseDeps(transport, factory), groupMessage({ readReceiptKey: null }));
      await flushUntil(
        () => transport.sentMessages.length >= 1,
        "transport.sentMessages to reach 1",
      );

      expect(transport.markedRead).toEqual([]);
    });

    it("shows typing during the turn and clears it to paused once the turn ends", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const events: RockyEvent[] = [
        { type: "text_delta", text: "Anya says hi." },
        { type: "result", subtype: "success", isError: false },
      ];
      const { factory } = createFakeRockySession({ events });

      handleIncomingMessage(baseDeps(transport, factory), groupMessage());
      await flushUntil(
        () => transport.sentMessages.length >= 1,
        "transport.sentMessages to reach 1",
      );

      expect(transport.typingSignals.length).toBeGreaterThanOrEqual(2);
      expect(transport.typingSignals[0]).toEqual({
        chatId: groupJid,
        presence: "composing",
      });
      expect(transport.typingSignals.at(-1)).toEqual({
        chatId: groupJid,
        presence: "paused",
      });
    });

    it("shows no typing when an untriggered message never opens a session", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const { factory } = createFakeRockySession({ events: [] });

      handleIncomingMessage(
        baseDeps(transport, factory),
        groupMessage({ isMentioned: false, isCommand: false }),
      );
      await flushQuiet();

      expect(transport.typingSignals).toEqual([]);
    });
  });

  it("plan 0005 Phase 8 — a reply longer than one WhatsApp bubble is sent as multiple, in-order chunks", async () => {
    const transport = createFakeTransport();
    await transport.start();
    // Genuinely long — several real paragraphs, not a repeated single
    // character, so this also exercises the paragraph-boundary preference
    // in `chunk-message.ts` rather than just the hard-cut fallback.
    const longReply = Array.from(
      { length: 30 },
      (_, i) =>
        `Paragraph ${i + 1}: this is a real sentence with real words, describing something a person might actually ask Anya about, long enough across thirty of these to genuinely exceed one WhatsApp message.`,
    ).join("\n\n");
    const events: RockyEvent[] = [
      { type: "text_delta", text: longReply },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(baseDeps(transport, factory), groupMessage());
    await flushUntil(
      () => transport.sentMessages.length >= 2,
      "transport.sentMessages to reach at least 2 (the reply got chunked)",
    );

    expect(transport.sentMessages.length).toBeGreaterThan(1);
    for (const [i, sent] of transport.sentMessages.entries()) {
      expect(sent.chatId).toBe(groupJid);
      expect(sent.text.length).toBeLessThanOrEqual(4020); // MAX_CHARS_PER_CHUNK + marker room
      expect(sent.text).toMatch(new RegExp(`^\\(${i + 1}/${transport.sentMessages.length}\\) `));
    }
    // No content dropped or duplicated across the split, even at whatever
    // paragraph boundary each cut landed on — checked on the whitespace-
    // normalized text rather than byte-for-byte, since a cut deliberately
    // trims the whitespace immediately at the split point.
    const reassembled = transport.sentMessages
      .map((s) => s.text.replace(/^\(\d+\/\d+\) /, ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const original = longReply.replace(/\s+/g, " ").trim();
    expect(reassembled).toBe(original);
  });

  it("dry run logs the would-be reply but never calls transport.send", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "would have said this" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(baseDeps(transport, factory, { dryRun: true }), groupMessage());
    await flushQuiet();

    expect(transport.sentMessages).toEqual([]);
  });

  it("discovery mode (no chapter_groups configured) never reaches the session factory", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const { factory, recorder } = createFakeRockySession({ events: [] });

    handleIncomingMessage(
      baseDeps(transport, factory, { configuredGroups: new Map() }),
      groupMessage(),
    );
    await flushQuiet();

    expect(recorder.providerIdsRequested).toEqual([]);
    expect(transport.sentMessages).toEqual([]);
  });

  /**
   * Discovery mode is a statement about *groups*. The guard used to sit above
   * the organiser-DM branch and return unconditionally, so on a fresh
   * deployment — no `chapter_groups` rows, no `WHATSAPP_GROUP_JID` — every
   * message returned there, the DM included.
   *
   * That inverts the invariant the rest of the codebase is built on:
   * `identity/access.ts` grants the organiser DM everything precisely "so the
   * person setting things up is never locked out of the very system they're
   * setting up", and `context.ts` handles a null organization for exactly
   * this state. The operator would DM Anya to find out the group JID — the
   * documented way to get one — and get silence, forever.
   */
  it("still answers the organiser DM while in discovery mode, so the operator can never be locked out", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const { factory } = createFakeRockySession({
      events: [
        { type: "text_delta", text: "Anya's here." },
        { type: "result", isError: false, subtype: "success" },
      ],
    });

    handleIncomingMessage(
      baseDeps(transport, factory, {
        configuredGroups: new Map(),
        configuredOrganiserDmJid: senderJid,
      }),
      groupMessage({
        chatId: senderJid,
        isGroup: false,
        text: "/status",
        isMentioned: false,
        isCommand: true,
      }),
    );
    await flushUntil(() => transport.sentMessages.length >= 1, "transport.sentMessages to reach 1");

    expect(transport.sentMessages).toHaveLength(1);
  });

  /**
   * ADR 0018's own motivating case: a configured creator JID, on a fresh
   * deployment, before they are a synced member of any group, before they
   * are the organiser DM, and before anyone has listed them in
   * `organizations.creatorContacts`. The admission gate in
   * `processTurnForBatch` must not drop this DM — if it does, `isCreator`,
   * `resolveAccess`, and the roles tool server are all unreachable, and the
   * "no bootstrapping dance" promise this mechanism exists to keep is
   * silently broken for exactly the caller it was built for.
   */
  it("still answers a configured creator JID's DM even with no group membership yet, so a fresh deployment's founder is never locked out", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const { factory } = createFakeRockySession({
      events: [
        { type: "text_delta", text: "Anya's here." },
        { type: "result", isError: false, subtype: "success" },
      ],
    });

    handleIncomingMessage(
      baseDeps(transport, factory, {
        configuredGroups: new Map(),
        configuredCreatorJids: new Set([senderJid]),
      }),
      groupMessage({
        chatId: senderJid,
        isGroup: false,
        text: "/status",
        isMentioned: false,
        isCommand: true,
      }),
    );
    await flushUntil(() => transport.sentMessages.length >= 1, "transport.sentMessages to reach 1");

    expect(transport.sentMessages).toHaveLength(1);
  });

  it("a [[sticker:mood]] marker in the reply is stripped from the text and sent as a real sticker", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      {
        type: "text_delta",
        text: "Anya found three tasks. [[sticker:excited]]",
      },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(baseDeps(transport, factory), groupMessage());
    // The sticker is a *second* send, after the text — polling on the text alone
    // returns while the sticker is still in flight, which then reads as "no
    // sticker was sent" and is indistinguishable from a real regression.
    await flushUntil(() => transport.sentStickers.length >= 1, "transport.sentStickers to reach 1");

    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.text).toBe("Anya found three tasks.");
    expect(transport.sentStickers).toHaveLength(1);
    expect(transport.sentStickers[0]?.chatId).toBe(groupJid);
    expect(transport.sentStickers[0]?.source.byteLength).toBeGreaterThan(0);
  });

  it("an invalid/hallucinated mood is stripped from the text but never sent as a sticker", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "hello [[sticker:not_a_real_mood]]" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(baseDeps(transport, factory), groupMessage());
    await flushQuiet();

    expect(transport.sentMessages[0]?.text).toBe("hello");
    expect(transport.sentStickers).toEqual([]);
  });

  it("dry run blocks a chosen sticker from being sent, same as it blocks the text reply", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "hi [[sticker:calm]]" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(baseDeps(transport, factory, { dryRun: true }), groupMessage());
    await flushQuiet();

    expect(transport.sentMessages).toEqual([]);
    expect(transport.sentStickers).toEqual([]);
  });

  it("an image-only message (text: null, image present) still reaches runTurn — the text===null gate checks image too", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "Anya sees a picture!" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(
      baseDeps(transport, factory),
      groupMessage({
        text: null,
        image: {
          mimeType: "image/png",
          download: async () => Buffer.from("fake-png-bytes"),
        },
      }),
    );
    await flushUntil(() => transport.sentMessages.length >= 1, "transport.sentMessages to reach 1");

    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.text).toBe("Anya sees a picture!");
  });

  describe("voice-note transcription (plan 0005 Phase 8)", () => {
    function voiceNoteMessage(
      overrides: Partial<InboundMessage> = {},
      voiceNoteOverrides: Partial<NonNullable<InboundMessage["voiceNote"]>> = {},
    ): InboundMessage {
      return groupMessage({
        text: null,
        kind: "audio",
        voiceNote: {
          mimeType: "audio/ogg; codecs=opus",
          sizeBytes: 12_345,
          download: async () => Buffer.from("fake-ogg-opus-bytes"),
          ...voiceNoteOverrides,
        },
        ...overrides,
      });
    }

    it("a successfully transcribed voice note is treated exactly like typed text — same reply, same archived body", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const events: RockyEvent[] = [
        { type: "text_delta", text: "Got it, I'll add that to the agenda." },
        { type: "result", subtype: "success", isError: false },
      ];
      const { factory } = createFakeRockySession({ events });

      handleIncomingMessage(
        baseDeps(transport, factory, {
          transcriber: createFakeTranscriber({
            text: "please add the venue change to the agenda",
            durationSeconds: 8,
          }),
        }),
        voiceNoteMessage(),
      );
      await flushUntil(
        () => transport.sentMessages.length >= 1,
        "transport.sentMessages to reach 1",
      );

      expect(transport.sentMessages).toHaveLength(1);
      expect(transport.sentMessages[0]?.text).toBe("Got it, I'll add that to the agenda.");

      // Archived exactly like typed text — plan 0001 §4.2's already-settled
      // "a transcript gets no special treatment" reasoning, made concrete:
      // the row's body carries the real transcript, not the placeholder a
      // never-transcribed voice note leaves behind.
      // Matched by body content, not position — other tests in this file
      // insert their own rows into the same `groupJid` chat, so "the first
      // (or last) row" is not reliably *this* test's row.
      const [row] = await handle.db
        .select({ body: messages.body, kind: messages.kind })
        .from(messages)
        .where(eq(messages.body, "please add the venue change to the agenda"));
      expect(row?.kind).toBe("audio");
      expect(row?.body).toBe("please add the venue change to the agenda");
    });

    it("a voice note over the length cap gets a deterministic refusal — no session is ever created", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const { factory, recorder } = createFakeRockySession({ events: [] });

      handleIncomingMessage(
        baseDeps(transport, factory, {
          transcriber: createFakeTranscriber(),
        }),
        voiceNoteMessage(
          {},
          // Comfortably over turn.ts's MAX_VOICE_NOTE_BYTES (3 MiB).
          { sizeBytes: 10 * 1024 * 1024 },
        ),
      );
      await flushUntil(
        () => transport.sentMessages.length >= 1,
        "transport.sentMessages to reach 1",
      );

      expect(transport.sentMessages).toHaveLength(1);
      expect(transport.sentMessages[0]?.text).toContain("bit long");
      // No model session was ever spun up for a note this codebase already
      // knows it will refuse — the deterministic-refusal path returns before
      // any session is created, the same posture the usage-cap block above
      // this one in turn.ts already established.
      expect(recorder.providerIdsRequested).toEqual([]);
    });

    it("a voice note the transcriber can't transcribe gets an honest, deterministic reply — never silently dropped", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const { factory, recorder } = createFakeRockySession({ events: [] });

      handleIncomingMessage(
        baseDeps(transport, factory, {
          transcriber: createFakeTranscriber({ failing: true }),
        }),
        voiceNoteMessage(),
      );
      await flushUntil(
        () => transport.sentMessages.length >= 1,
        "transport.sentMessages to reach 1",
      );

      expect(transport.sentMessages).toHaveLength(1);
      expect(transport.sentMessages[0]?.text).toContain("couldn't");
      expect(recorder.providerIdsRequested).toEqual([]);
    });

    it("a voice note with no transcriber configured degrades to the same honest reply as a provider failure", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const { factory, recorder } = createFakeRockySession({ events: [] });

      handleIncomingMessage(
        baseDeps(transport, factory, { transcriber: null }),
        voiceNoteMessage(),
      );
      await flushUntil(
        () => transport.sentMessages.length >= 1,
        "transport.sentMessages to reach 1",
      );

      expect(transport.sentMessages).toHaveLength(1);
      expect(transport.sentMessages[0]?.text).toContain("couldn't");
      expect(recorder.providerIdsRequested).toEqual([]);
    });

    it("records the real transcription cost against the org-wide usage ledger", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const events: RockyEvent[] = [
        { type: "text_delta", text: "Noted." },
        { type: "result", subtype: "success", isError: false },
      ];
      const { factory } = createFakeRockySession({ events });

      const before = await handle.db
        .select({ costUsd: usageRecords.costUsd })
        .from(usageRecords)
        .where(
          and(
            eq(usageRecords.organizationId, organizationId),
            eq(usageRecords.kind, "transcription"),
          ),
        );

      handleIncomingMessage(
        baseDeps(transport, factory, {
          // `baseDeps`'s own default `organization` already uses this same
          // `organizationId` — no override needed.
          transcriber: createFakeTranscriber({ durationSeconds: 60 }),
        }),
        voiceNoteMessage(),
      );
      await flushUntil(
        () => transport.sentMessages.length >= 1,
        "transport.sentMessages to reach 1",
      );

      const after = await handle.db
        .select({ costUsd: usageRecords.costUsd, model: usageRecords.model })
        .from(usageRecords)
        .where(
          and(
            eq(usageRecords.organizationId, organizationId),
            eq(usageRecords.kind, "transcription"),
          ),
        );

      expect(after.length).toBe(before.length + 1);
      const newest = after[after.length - 1];
      expect(newest?.model).toBe("whisper-1");
      // 60 seconds = 1 minute at $0.006/min.
      expect(newest?.costUsd).toBeCloseTo(0.006, 6);
    });
  });

  describe("trigger-rule pipeline (ADR 0013)", () => {
    it("runs a turn for an untagged group message when an extra rule triggers", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const events: RockyEvent[] = [
        { type: "text_delta", text: "Anya jumps in uninvited." },
        { type: "result", subtype: "success", isError: false },
      ];
      const { factory } = createFakeRockySession({ events });

      handleIncomingMessage(
        baseDeps(transport, factory, {
          groupTriggerRules: [
            mentionOrCommandRule,
            async () => ({ triggered: true, rule: "stub" }),
          ],
        }),
        groupMessage({ isMentioned: false, isCommand: false }),
      );
      await flushUntil(
        () => transport.sentMessages.length >= 1,
        "transport.sentMessages to reach 1",
      );

      expect(transport.sentMessages).toHaveLength(1);
      expect(transport.sentMessages[0]?.text).toBe("Anya jumps in uninvited.");
    });

    it("stays silent when no rule in the pipeline triggers", async () => {
      const transport = createFakeTransport();
      await transport.start();
      const { factory } = createFakeRockySession({ events: [] });

      handleIncomingMessage(
        baseDeps(transport, factory, {
          groupTriggerRules: [mentionOrCommandRule, async () => null],
        }),
        groupMessage({ isMentioned: false, isCommand: false }),
      );
      await flushQuiet();

      expect(transport.sentMessages).toEqual([]);
    });

    it("never runs the group rule pipeline for the organiser DM", async () => {
      const dmJid = toJid("919876500099@s.whatsapp.net");
      const transport = createFakeTransport();
      await transport.start();
      const { factory } = createFakeRockySession({ events: [] });
      let ruleCalled = false;

      handleIncomingMessage(
        baseDeps(transport, factory, {
          configuredOrganiserDmJid: dmJid,
          groupTriggerRules: [
            mentionOrCommandRule,
            async () => {
              ruleCalled = true;
              return { triggered: true, rule: "stub" };
            },
          ],
        }),
        groupMessage({
          chatId: dmJid,
          isGroup: false,
          isMentioned: false,
          isCommand: false,
        }),
      );
      await flushQuiet();

      expect(ruleCalled).toBe(false);
      expect(transport.sentMessages).toEqual([]);
    });
  });

  describe("multi-group domain threading", () => {
    it("honours a Pipedream connection scoped to one domain-tagged group, and denies it from an org-wide group", async () => {
      // Rewritten 2026-08-13 (plan 0003): this used to prove a domain-scoped
      // `notion_write` role_grant threading into `resolveSessionTools`'
      // Notion server. Notion is gone; third-party tool visibility is now
      // governed entirely by a Pipedream connection's own scope row, never by
      // a `CapabilityKey` — `identity/capabilities.live.test.ts` already
      // covers domain-scoped role_grant resolution on its own, independent of
      // any MCP server, so that half of the original intent has coverage
      // elsewhere. What still needs proving end to end is that a connection
      // scoped to `group:<X>` is visible from a message in X and denied from
      // an org-wide group — the same "multi-group domain threading" shape,
      // on the mechanism that actually governs it now.
      const web3Jid = toJid("919876500061@s.whatsapp.net");
      await handle.db
        .insert(contacts)
        .values({ jid: web3Jid })
        .onConflictDoNothing({ target: contacts.jid });

      const [web3Domain] = await handle.db
        .insert(domains)
        .values({ organizationId, slug: "web3", name: "Web3" })
        .onConflictDoUpdate({
          target: [domains.organizationId, domains.slug],
          set: { name: "Web3" },
        })
        .returning();
      if (!web3Domain) throw new Error("expected an inserted domain");

      const web3Group = {
        jid: toJid("120363111111111111@g.us"),
        label: "Web3",
        domainId: web3Domain.id,
        audienceTiers: [],
      };

      // Entitlement half of `visibleTo`: web3Jid must currently be a member of
      // web3Group, matching `identity/sync.ts`'s `loadGroupMemberships` read.
      await handle.db
        .insert(groupParticipants)
        .values({ groupJid: web3Group.jid, contactJid: web3Jid })
        .onConflictDoNothing({
          target: [groupParticipants.groupJid, groupParticipants.contactJid],
        });

      const connection = await createConnection(handle.db, {
        organizationId,
        appSlug: "test_app",
        connectorJid: web3Jid,
      });
      await setConnectionScope(handle.db, {
        connectionId: connection.id,
        target: { kind: "classification", classification: "read" },
        scope: `group:${web3Group.jid}`,
        setByJid: web3Jid,
        reason: "live test",
      });
      await replaceToolCache(handle.db, () => new Date(), "test_app", [
        {
          toolName: "list_items",
          description: null,
          readOnlyHint: true,
          destructiveHint: null,
          idempotentHint: null,
        },
      ]);

      const toolName = qualifyMcpTool(pipedreamServerName(connection.id), "list_items");
      const permissionRequest = [
        { id: "req-1" as const, kind: "tool" as const, toolName, input: {} },
      ];
      const fakePipedreamConfig = {
        clientId: "fake",
        clientSecret: "fake",
        projectId: "fake",
        environment: "development" as const,
      };
      const pipedreamDeps: Partial<MessageHandlerDeps> = {
        pipedream: fakePipedreamConfig,
        mintPipedreamToken: () => Promise.resolve("fake-token-for-test"),
        // The actual session-tool mounting now goes through the port
        // (plan 0005 Phase 6, PR1) — without a real account source here,
        // `permittedTools` would stay empty and both assertions below would
        // see a "tool not available" deny regardless of scope.
        mcpAccountSource: createPipedreamAccountSource(
          fakePipedreamConfig,
          () => Promise.resolve("fake-token-for-test"),
          // Never actually reached — this test pre-populates the tool cache
          // via `replaceToolCache` below, so `loadCachedTools` never comes
          // back empty and the self-heal path never fires. Fake anyway
          // rather than a function that would throw if it somehow did.
          async (_db, _clock, _config, appSlug) => ({ appSlug, toolCount: 0 }),
          () => new Date(),
          "test",
          log,
        ),
      };

      // From the Web3 group: the connection's group-scoped visibility
      // applies — allowed.
      {
        const transport = createFakeTransport();
        await transport.start();
        const { factory, recorder } = createFakeRockySession(
          { events: [{ type: "result", subtype: "success", isError: false }] },
          permissionRequest,
        );
        handleIncomingMessage(
          baseDeps(transport, factory, {
            configuredGroups: new Map([[web3Group.jid, web3Group]]),
            ...pipedreamDeps,
          }),
          groupMessage({ chatId: web3Group.jid, senderJid: web3Jid }),
        );
        await flushQuiet();
        expect(recorder.permissionExchanges[0]?.decision.behavior).toBe("allow");
      }

      // From the plain (org-wide) test group: the connection's scope does not
      // cover this room — denied, same as having no connection at all.
      {
        const transport = createFakeTransport();
        await transport.start();
        const { factory, recorder } = createFakeRockySession(
          { events: [{ type: "result", subtype: "success", isError: false }] },
          permissionRequest,
        );
        handleIncomingMessage(
          baseDeps(transport, factory, pipedreamDeps),
          groupMessage({ senderJid: web3Jid }),
        );
        await flushQuiet();
        expect(recorder.permissionExchanges[0]?.decision.behavior).toBe("deny");
      }
    }, 20_000);
  });
});

describe("[[retract]] — unsending a leak", () => {
  /** Says something, then retracts it on the next turn. Returns a marker unique
   * to this call, so an assertion can find *this* test's leak — these tests
   * share one chat and retracted rows accumulate across them. */
  async function leakThenRetract(
    transport: ReturnType<typeof createFakeTransport>,
    marker = randomUUID().slice(0, 8),
  ) {
    const leak = createFakeRockySession({
      events: [
        {
          type: "text_delta",
          text: `Rahul is vegetarian and avoids dairy ${marker}.`,
        },
        { type: "result", subtype: "success", isError: false },
      ],
    });
    handleIncomingMessage(baseDeps(transport, leak.factory), groupMessage());
    // Poll for the leak's own send rather than sleeping past it: the retract turn
    // below can only find a run to delete once this message is recorded.
    await flushUntil(() => transport.sentMessages.length >= 1, "the leak to be sent");

    const retract = createFakeRockySession({
      events: [
        {
          type: "text_delta",
          text: "You're right, that wasn't mine to say here. [[retract]]",
        },
        { type: "result", subtype: "success", isError: false },
      ],
    });
    handleIncomingMessage(baseDeps(transport, retract.factory), groupMessage());
    // Wait for the retract turn's own reply, which `handle-message.ts` sends
    // *after* the delete attempt and the `markRetracted` that follows it — so its
    // arrival is the signal that the whole retraction path has run, in both the
    // succeeded and the refused case.
    //
    // Both of the callers that read the database rather than the transport were
    // failing before this. They ran their query the moment the helper returned,
    // and the helper's fixed 8s wait was not enough for the retract turn's chain
    // to reach `markRetracted` — so "no retracted row" and "no couldn't-unsend
    // note" were both just reads that arrived early. The sibling test that polls
    // `deletedMessages` passed throughout, which is what made this look like a
    // product bug rather than a racing assertion.
    await flushUntil(() => transport.sentMessages.length >= 2, "the retract turn's reply");
    return marker;
  }

  it("deletes the leaked message and strips the marker from what it says", async () => {
    const transport = createFakeTransport();
    await transport.start();
    await leakThenRetract(transport);

    // The leak is gone from the chat...
    expect(transport.deletedMessages).toHaveLength(1);
    expect(transport.deletedMessages[0]?.chatId).toBe(groupJid);
    expect(transport.deletedMessages[0]?.providerMessageId).toBeTruthy();

    // ...and the marker never reaches the group as literal text.
    const reply = transport.sentMessages[1]?.text ?? "";
    expect(reply).not.toContain("[[");
    expect(reply).toContain("wasn't mine to say here");
  });

  it("marks the row retracted but keeps its body, so the record outlives the message", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const marker = await leakThenRetract(transport);

    const rows = await handle.db
      .select({
        body: messages.body,
        retractedAt: messages.retractedAt,
      })
      .from(messages)
      .where(eq(messages.chatId, groupJid));

    const retracted = rows.filter((r) => r.retractedAt !== null && (r.body ?? "").includes(marker));
    expect(retracted).toHaveLength(1);
    // Deliberately still readable: retraction removes it from WhatsApp, not
    // from the record, or "delete that" becomes a way to erase what Anya
    // disclosed.
    expect(retracted[0]?.body).toContain("vegetarian");
  });

  it("says it could not unsend when WhatsApp refuses, instead of implying it worked", async () => {
    const transport = createFakeTransport();
    await transport.start();
    transport.failNextDelete();
    await leakThenRetract(transport);

    expect(transport.deletedMessages).toHaveLength(0);
    // "I've removed that" while the message is still on everyone's screen is a
    // worse failure than the leak, because the person stops worrying about it.
    expect(transport.sentMessages[1]?.text ?? "").toMatch(/couldn't unsend/i);
  });

  it("never reaches back past the last human message", async () => {
    const transport = createFakeTransport();
    await transport.start();

    // An older exchange of Anya's, then a human message, then the leak.
    const older = createFakeRockySession({
      events: [
        { type: "text_delta", text: "An earlier, unrelated answer." },
        { type: "result", subtype: "success", isError: false },
      ],
    });
    handleIncomingMessage(baseDeps(transport, older.factory), groupMessage());
    // Waits for the *older* turn's own reply, not for a deletion — nothing has
    // been retracted at this point, and polling for one here waited out the
    // whole timeout.
    await flushUntil(() => transport.sentMessages.length >= 1, "the older turn's reply");

    await leakThenRetract(transport);
    await flushUntil(
      () => transport.deletedMessages.length >= 1,
      "the retraction to delete something",
    );

    // Only the leak. Retraction is for what she just said — not a way to sweep
    // a conversation.
    expect(transport.deletedMessages).toHaveLength(1);
  });
});
