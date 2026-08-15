import { describe, expect, it, vi } from "vitest";
import { createMessageBatcher, type BatchedMessage } from "./message-batch.js";
import type { Clock } from "../lib/time.js";
import type { InboundImage } from "../transport/types.js";
import { toJid } from "../transport/jid.js";

function fixedClock(at: number): Clock {
  return () => new Date(at);
}

function entry(overrides: {
  text?: string | null;
  chatId?: string;
  senderJid?: string;
  isMentioned?: boolean;
  isCommand?: boolean;
  mentionedJids?: string[];
  image?: InboundImage | null;
} = {}): BatchedMessage {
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
    repliedTo: null,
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
      image: { mimeType: "image/jpeg", download: async () => new Uint8Array() } as never,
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
      image: { mimeType: "image/jpeg", download: async () => new Uint8Array() } as never,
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
