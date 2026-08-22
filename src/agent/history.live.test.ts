/**
 * `loadRecentHistory` against a real Postgres — the ordering/exclusion/limit
 * behaviour of a real `select().leftJoin().orderBy().limit()` isn't
 * meaningfully testable against a mock of drizzle's query builder (same
 * reasoning as every other `agent/*.live.test.ts` file). Uses the real
 * `recordInboundMessage` to seed rows, exactly the path production writes
 * through.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { contacts, messages } from "../db/schema.js";
import { recordInboundMessage } from "../transport/repository.js";
import { toJid } from "../transport/jid.js";
import type { InboundMessage } from "../transport/types.js";
import {
  HISTORY_MAX_MESSAGES,
  HISTORY_MIN_MESSAGES,
  HISTORY_WINDOW_MINUTES,
  loadRecentHistory,
} from "./history.js";

const config = loadConfig();
let handle: DbHandle;

const chatId = toJid("120363500000000000@g.us");
const rahul = toJid("919876500071@s.whatsapp.net");
const priya = toJid("919876500072@s.whatsapp.net");

function baseMessage(overrides: Partial<InboundMessage>): InboundMessage {
  return {
    id: null,
    chatId,
    senderJid: rahul,
    senderName: "Rahul",
    isGroup: true,
    kind: "text",
    text: "hello",
    image: null,
    voiceNote: null,
    attachment: null,
    isMentioned: false,
    isCommand: false,
    mentionedJids: [],
    repliedTo: null,
    readReceiptKey: null,
    sentAt: new Date(),
    raw: {},
    ...overrides,
  };
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([
      { jid: rahul, pushName: "Rahul" },
      { jid: priya, pushName: "Priya" },
    ])
    .onConflictDoNothing({ target: contacts.jid });
});

afterAll(async () => {
  await handle.db.delete(messages).where(eq(messages.chatId, chatId));
  await handle.close();
});

describe("loadRecentHistory (live)", () => {
  it("returns messages oldest first, with sender push names joined in", async () => {
    const t0 = new Date("2026-08-11T09:00:00Z");
    await recordInboundMessage(
      handle.db,
      () => t0,
      baseMessage({
        id: "hist-1",
        senderJid: rahul,
        text: "anyone free to check the venue?",
        sentAt: t0,
      }),
      "zaileys",
    );
    const t1 = new Date("2026-08-11T09:01:00Z");
    await recordInboundMessage(
      handle.db,
      () => t1,
      baseMessage({
        id: "hist-2",
        senderJid: priya,
        senderName: "Priya",
        text: "I can look",
        sentAt: t1,
      }),
      "zaileys",
    );

    const history = await loadRecentHistory(handle.db, chatId, null);
    const relevant = history.filter(
      (m) => m.body.includes("venue") || m.body.includes("I can look"),
    );
    expect(relevant).toHaveLength(2);
    expect(relevant[0]?.senderName).toBe("Rahul");
    expect(relevant[0]?.body).toContain("venue");
    expect(relevant[1]?.senderName).toBe("Priya");
    expect(relevant[1]?.body).toBe("I can look");
  });

  it("excludes the triggering message by providerMessageId when given", async () => {
    const t = new Date("2026-08-11T09:05:00Z");
    await recordInboundMessage(
      handle.db,
      () => t,
      baseMessage({
        id: "hist-exclude-me",
        senderJid: rahul,
        text: "this is the triggering message",
        sentAt: t,
      }),
      "zaileys",
    );

    const history = await loadRecentHistory(handle.db, chatId, "hist-exclude-me");
    expect(history.some((m) => m.body === "this is the triggering message")).toBe(false);
  });

  it("keeps only HISTORY_MIN_MESSAGES when everything is outside the window", async () => {
    // All HISTORY_MIN_MESSAGES + 5 messages, a quiet-then-abandoned chat.
    // Nothing past the baseline should survive: this is the "unchanged from
    // the old flat limit" case.
    //
    // `sentAt` is faked to a fixed past date (only `ORDER BY` and display
    // ever read it), but the window cutoff itself compares against
    // `created_at` — a real, DB-side `now()` default (`db/schema.ts`) that
    // cannot be backdated by this test's injected clock the way `sentAt`
    // can. Found in review, the hard way: the original version of this test
    // faked `now` to `base + 2 * WINDOW` (i.e. relative to the year-2026
    // `base`), which meant the *real* `created_at` (whenever this test
    // actually runs) always evaluated as "inside the window" no matter what
    // — silently making this assertion pass for the wrong reason, then
    // outright fail once the cutoff switched from `sentAt` to `created_at`.
    // Fixed by making `now` relative to real wall-clock time instead, which
    // is the one thing actually controllable here without waiting for real
    // elapsed time.
    const denseChatId = toJid("120363500000000001@g.us");
    const base = new Date("2026-01-01T00:00:00Z");
    for (let i = 0; i < HISTORY_MIN_MESSAGES + 5; i++) {
      const sentAt = new Date(base.getTime() + i * 1000);
      await recordInboundMessage(
        handle.db,
        () => sentAt,
        baseMessage({ id: `dense-${i}`, chatId: denseChatId, text: `message ${i}`, sentAt }),
        "zaileys",
      );
    }

    const now = new Date(Date.now() + 2 * HISTORY_WINDOW_MINUTES * 60_000);
    const history = await loadRecentHistory(handle.db, denseChatId, null, now);
    expect(history.length).toBe(HISTORY_MIN_MESSAGES);
    await handle.db.delete(messages).where(eq(messages.chatId, denseChatId));
  });

  it("keeps additional messages beyond the baseline when they're inside the window", async () => {
    // HISTORY_MIN_MESSAGES + 5 messages, all recorded moments ago — a
    // genuinely busy chat. All of them should survive, since they're all
    // inside HISTORY_WINDOW_MINUTES even past the first HISTORY_MIN_MESSAGES.
    // `now` is real current time, read *after* seeding (see the previous
    // test's own note on why `created_at` can't be backdated) — every
    // row's real insertion time is then trivially within the window.
    const busyChatId = toJid("120363500000000004@g.us");
    const base = new Date("2026-01-01T00:00:00Z");
    const count = HISTORY_MIN_MESSAGES + 5;
    for (let i = 0; i < count; i++) {
      const sentAt = new Date(base.getTime() + i * 1000);
      await recordInboundMessage(
        handle.db,
        () => sentAt,
        baseMessage({ id: `busy-${i}`, chatId: busyChatId, text: `message ${i}`, sentAt }),
        "zaileys",
      );
    }

    const history = await loadRecentHistory(handle.db, busyChatId, null, new Date());
    expect(history.length).toBe(count);
    await handle.db.delete(messages).where(eq(messages.chatId, busyChatId));
  });

  it("never returns more than HISTORY_MAX_MESSAGES even when the whole window is busy", async () => {
    // Same "now is real, read after seeding" reasoning as the previous test.
    const packedChatId = toJid("120363500000000005@g.us");
    const base = new Date("2026-01-01T00:00:00Z");
    const count = HISTORY_MAX_MESSAGES + 10;
    for (let i = 0; i < count; i++) {
      const sentAt = new Date(base.getTime() + i * 1000);
      await recordInboundMessage(
        handle.db,
        () => sentAt,
        baseMessage({ id: `packed-${i}`, chatId: packedChatId, text: `message ${i}`, sentAt }),
        "zaileys",
      );
    }

    const history = await loadRecentHistory(handle.db, packedChatId, null, new Date());
    expect(history.length).toBe(HISTORY_MAX_MESSAGES);
    await handle.db.delete(messages).where(eq(messages.chatId, packedChatId));
  });

  it("returns an empty array for a chat with no recorded messages", async () => {
    const emptyChatId = toJid("120363500000000002@g.us");
    const history = await loadRecentHistory(handle.db, emptyChatId, null);
    expect(history).toEqual([]);
  });

  /**
   * `provider_message_id` is nullable by design, and SQL evaluates
   * `NULL <> 'abc'` to NULL, not TRUE — so the bare `ne()` this exclusion used
   * to be silently dropped *every* id-less message, not just the one being
   * excluded.
   *
   * The symptom was maddening rather than obvious: the same chat produced two
   * different histories on consecutive turns depending on whether the
   * triggering message happened to carry an id, with nothing logged either
   * way. Every existing test in this file uses ids uniformly, which is
   * exactly why none of them could see it — this one deliberately mixes them.
   */
  it("keeps messages that have no provider id when excluding one that does", async () => {
    const mixedChatId = toJid("120363500000000003@g.us");
    const seed = async (id: string | null, text: string, offset: number) => {
      await recordInboundMessage(
        handle.db,
        () => new Date(Date.now() + offset * 1000),
        baseMessage({
          id,
          chatId: mixedChatId,
          text,
          sentAt: new Date(Date.now() + offset * 1000),
        }),
        "zaileys",
      );
    };

    await seed(null, "no id one", 0);
    await seed("mixed-a", "has an id", 1);
    await seed(null, "no id two", 2);
    await seed("mixed-current", "the triggering message", 3);

    const history = await loadRecentHistory(handle.db, mixedChatId, "mixed-current");
    const bodies = history.map((m) => m.body);

    expect(bodies).toContain("no id one");
    expect(bodies).toContain("no id two");
    expect(bodies).toContain("has an id");
    expect(bodies).not.toContain("the triggering message");

    await handle.db.delete(messages).where(eq(messages.chatId, mixedChatId));
  });
});
