import { describe, expect, it, vi } from "vitest";
import { createMessageBatcher, mergeBatchMessages, type BatchedMessage } from "./message-batch.js";
import type { Clock } from "../lib/time.js";
import type { InboundImage, RepliedToAccessor } from "../transport/types.js";
import { toJid } from "../transport/jid.js";

function fixedClock(at: number): Clock {
  return () => new Date(at);
}

function entry(
  overrides: {
    text?: string | null;
    chatId?: string;
    senderJid?: string;
    isMentioned?: boolean;
    isCommand?: boolean;
    mentionedJids?: string[];
    image?: InboundImage | null;
    repliedTo?: RepliedToAccessor | null;
  } = {},
): BatchedMessage {
  const message = {
    id: "provider-id",
    chatId: toJid(overrides.chatId ?? "919000000001@s.whatsapp.net"),
    senderJid: toJid(overrides.senderJid ?? "919000000001@s.whatsapp.net"),
    senderName: "Someone",
    isGroup: false,
    kind: "text",
    text: overrides.text === undefined ? "hello" : overrides.text,
    image: overrides.image ?? null,
    voiceNote: null,
    attachment: null,
    isMentioned: overrides.isMentioned ?? false,
    isCommand: overrides.isCommand ?? false,
    mentionedJids: (overrides.mentionedJids ?? []).map(toJid),
    repliedTo: overrides.repliedTo ?? null,
    sentAt: new Date(0),
    readReceiptKey: null,
    raw: null,
  } as never;
  return { message, sourceMessageId: "row-id" };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("createMessageBatcher", () => {
  it("defers a plain text message to a timer, returning no group to process now", () => {
    const onIdleFlush = vi.fn();
    const batcher = createMessageBatcher(50, 500, onIdleFlush);
    const groups = batcher.submit(fixedClock(0), entry({ text: "hey" }));
    expect(groups).toEqual([]);
    expect(onIdleFlush).not.toHaveBeenCalled();
  });

  it("flushes a single message via the timer once the debounce window elapses", async () => {
    const onIdleFlush = vi.fn();
    const batcher = createMessageBatcher(20, 500, onIdleFlush);
    const e = entry({ text: "hey" });
    batcher.submit(fixedClock(0), e);
    await delay(40);
    expect(onIdleFlush).toHaveBeenCalledTimes(1);
    expect(onIdleFlush).toHaveBeenCalledWith([e]);
  });

  it("merges a second message that arrives inside the debounce window into the same group", async () => {
    const onIdleFlush = vi.fn();
    const batcher = createMessageBatcher(30, 500, onIdleFlush);
    const first = entry({ text: "hey" });
    const second = entry({ text: "actually never mind" });
    batcher.submit(fixedClock(0), first);
    batcher.submit(fixedClock(10), second);
    await delay(50);
    expect(onIdleFlush).toHaveBeenCalledTimes(1);
    expect(onIdleFlush).toHaveBeenCalledWith([first, second]);
  });

  it("resets the debounce timer on every new message, not just the first", async () => {
    const onIdleFlush = vi.fn();
    const batcher = createMessageBatcher(30, 5000, onIdleFlush);
    const first = entry({ text: "one" });
    batcher.submit(fixedClock(0), first);
    // Arrives just before the first timer would have fired — if the timer
    // weren't reset, onIdleFlush would already have fired by now with only
    // `first` in it.
    await delay(20);
    const second = entry({ text: "two" });
    batcher.submit(fixedClock(20), second);
    await delay(20);
    expect(onIdleFlush).not.toHaveBeenCalled();
    await delay(20);
    expect(onIdleFlush).toHaveBeenCalledTimes(1);
    expect(onIdleFlush).toHaveBeenCalledWith([first, second]);
  });

  it("force-flushes everything accumulated once the max-wait ceiling is reached, even mid-burst", () => {
    const onIdleFlush = vi.fn();
    const batcher = createMessageBatcher(1000, 100, onIdleFlush);
    const first = entry({ text: "one" });
    const second = entry({ text: "two" });
    const third = entry({ text: "three" });
    batcher.submit(fixedClock(0), first);
    batcher.submit(fixedClock(50), second);
    // Still within the 1000ms debounce window each time, but cumulative
    // elapsed time (110ms) now exceeds the 100ms max-wait ceiling — must
    // flush synchronously, not wait for another debounce timer.
    const groups = batcher.submit(fixedClock(110), third);
    expect(groups).toEqual([[first, second, third]]);
    expect(onIdleFlush).not.toHaveBeenCalled();
  });

  it("keeps different senders in the same chat (a group) in separate batches", async () => {
    const onIdleFlush = vi.fn();
    const batcher = createMessageBatcher(20, 500, onIdleFlush);
    const fromAlice = entry({
      chatId: "120363000000000001@g.us",
      senderJid: "919000000002@s.whatsapp.net",
      text: "hi",
    });
    const fromBob = entry({
      chatId: "120363000000000001@g.us",
      senderJid: "919000000003@s.whatsapp.net",
      text: "lol",
    });
    batcher.submit(fixedClock(0), fromAlice);
    batcher.submit(fixedClock(5), fromBob);
    await delay(40);
    expect(onIdleFlush).toHaveBeenCalledTimes(2);
    expect(onIdleFlush).toHaveBeenCalledWith([fromAlice]);
    expect(onIdleFlush).toHaveBeenCalledWith([fromBob]);
  });

  it("processes an image message immediately, bypassing batching entirely", () => {
    const onIdleFlush = vi.fn();
    const batcher = createMessageBatcher(1000, 5000, onIdleFlush);
    const withImage = entry({
      text: null,
      image: {
        mimeType: "image/jpeg",
        download: async () => new Uint8Array(),
      } as never,
    });
    const groups = batcher.submit(fixedClock(0), withImage);
    expect(groups).toEqual([[withImage]]);
  });

  it("flushes a pending text batch first, then processes a bypassing image separately, in order", () => {
    const onIdleFlush = vi.fn();
    const batcher = createMessageBatcher(1000, 5000, onIdleFlush);
    const textEntry = entry({ text: "one sec" });
    batcher.submit(fixedClock(0), textEntry);
    const imageEntry = entry({
      text: null,
      image: {
        mimeType: "image/jpeg",
        download: async () => new Uint8Array(),
      } as never,
    });
    const groups = batcher.submit(fixedClock(10), imageEntry);
    expect(groups).toEqual([[textEntry], [imageEntry]]);
    // The pending timer for the flushed text batch must not also fire later.
    expect(onIdleFlush).not.toHaveBeenCalled();
  });

  it("bypasses batching for a message with no text and no media (e.g. a bare sticker)", () => {
    const onIdleFlush = vi.fn();
    const batcher = createMessageBatcher(1000, 5000, onIdleFlush);
    const bareEntry = entry({ text: null });
    const groups = batcher.submit(fixedClock(0), bareEntry);
    expect(groups).toEqual([[bareEntry]]);
  });
});

describe("mergeBatchMessages", () => {
  // `quoteKey: null` throughout — this suite is about which bubble's
  // accessor wins the merge, not about verifying authorship (that's
  // `triggers.test.ts`'s `createReplyToAnyaRule` coverage, plan 0007
  // scenario 19); `mergedRepliedTo` itself never reads this field.
  function repliesToAnya(text: string | null = "an Anya reply"): RepliedToAccessor {
    return async () => ({ isFromMe: true, text, quoteKey: null });
  }
  function repliesToSomeoneElse(text: string | null = "someone else's message"): RepliedToAccessor {
    return async () => ({ isFromMe: false, text, quoteKey: null });
  }

  // Greptile P1 (first attempt), verified real: `{ ...last, ... }` alone
  // took `repliedTo` from the *last* bubble — usually `null` for a plain
  // unquoted follow-up — silently erasing a genuine reply-quote to Anya
  // that happened earlier in the same burst.
  it("keeps an earlier reply-quote to Anya even when the last bubble in the batch has none", async () => {
    const replyToAnya = entry({ text: "wait", repliedTo: repliesToAnya() });
    const plainFollowUp = entry({ text: "actually nvm" });
    const merged = mergeBatchMessages([replyToAnya, plainFollowUp]);
    expect(merged.text).toBe("wait\nactually nvm");
    const resolved = await merged.repliedTo?.();
    expect(resolved?.isFromMe).toBe(true);
  });

  it("stays null when nothing in the batch was a reply-quote at all", () => {
    const merged = mergeBatchMessages([entry({ text: "one" }), entry({ text: "two" })]);
    expect(merged.repliedTo).toBeNull();
  });

  // Greptile P1 (second round, on the first attempt's own fix): picking
  // the *first* non-null repliedTo regardless of who it targets breaks a
  // different real case — quoting some other participant first, then
  // genuinely quoting Anya in a later bubble. createReplyToAnyaRule checks
  // `replied.isFromMe`, so grabbing the first (non-Anya) quote made the
  // rule exit before ever seeing the later, genuine one.
  it("finds a genuine reply-quote to Anya even when an earlier bubble replied to someone else first", async () => {
    const repliedToOther = entry({
      text: "totally agree",
      repliedTo: repliesToSomeoneElse(),
    });
    const repliedToAnya = entry({
      text: "ok but anya what about the venue",
      repliedTo: repliesToAnya("venue's still open"),
    });
    const merged = mergeBatchMessages([repliedToOther, repliedToAnya]);
    const resolved = await merged.repliedTo?.();
    expect(resolved?.isFromMe).toBe(true);
    expect(resolved?.text).toBe("venue's still open");
  });

  // Greptile P1, round 3: a candidate quote to Anya with no text (a
  // sticker she sent) still isn't evaluable by createReplyToAnyaRule
  // (it requires replied.text !== null too) — an earlier textless Anya
  // quote must not mask a later, genuinely evaluable one.
  it("skips a textless Anya reply-quote in favor of a later, text-bearing one", async () => {
    const repliedToStickerFirst = entry({
      text: "haha",
      repliedTo: repliesToAnya(null),
    });
    const repliedToRealAnswer = entry({
      text: "wait what about the actual venue",
      repliedTo: repliesToAnya("venue's still open"),
    });
    const merged = mergeBatchMessages([repliedToStickerFirst, repliedToRealAnswer]);
    const resolved = await merged.repliedTo?.();
    expect(resolved?.isFromMe).toBe(true);
    expect(resolved?.text).toBe("venue's still open");
  });

  it("resolves to the non-Anya reply when nothing in the batch quoted Anya at all", async () => {
    const merged = mergeBatchMessages([
      entry({ text: "lol", repliedTo: repliesToSomeoneElse() }),
      entry({ text: "same", repliedTo: repliesToSomeoneElse() }),
    ]);
    const resolved = await merged.repliedTo?.();
    // Same outcome createReplyToAnyaRule already produces for a single,
    // un-batched message that replies to a human: `!replied.isFromMe`
    // is true, so the rule correctly no-ops either way.
    expect(resolved?.isFromMe).toBe(false);
  });

  it("returns the original accessor unwrapped when only one bubble in the batch has a repliedTo", () => {
    const onlyAccessor = repliesToAnya();
    const merged = mergeBatchMessages([
      entry({ text: "one" }),
      entry({ text: "two", repliedTo: onlyAccessor }),
    ]);
    expect(merged.repliedTo).toBe(onlyAccessor);
  });

  // Greptile P1, round 4: mentionedJids has exactly one real consumer
  // (createReplyToAnyaRule's own pre-filter), and that pre-filter's
  // correlation only makes sense within a single original message. An
  // unrelated bubble mentioning someone else must not poison a genuinely
  // clean reply-quote to Anya sitting in a different bubble of the same
  // burst.
  it("does not let an unrelated bubble's mention poison a clean reply-quote to Anya elsewhere in the batch", () => {
    const repliedToAnyaCleanly = entry({
      text: "ok but anya what about the venue",
      repliedTo: repliesToAnya("venue's still open"),
      mentionedJids: [],
    });
    const unrelatedMention = entry({
      text: "@rahul check this out",
      mentionedJids: ["919000000009@s.whatsapp.net"],
    });
    const merged = mergeBatchMessages([repliedToAnyaCleanly, unrelatedMention]);
    expect(merged.mentionedJids).toEqual([]);
  });

  it("still includes a mention that co-occurs in the same bubble as its own reply-quote", () => {
    const repliedAndMentionedTogether = entry({
      text: "@rahul what do you think about this",
      repliedTo: repliesToAnya(),
      mentionedJids: ["919000000009@s.whatsapp.net"],
    });
    const merged = mergeBatchMessages([entry({ text: "hey" }), repliedAndMentionedTogether]);
    expect(merged.mentionedJids).toEqual(["919000000009@s.whatsapp.net"]);
  });
});
