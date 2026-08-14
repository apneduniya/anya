import { describe, expect, it } from "vitest";
import { createChatMessageQueue } from "./message-queue.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("createChatMessageQueue", () => {
  it("runs tasks for the same chat strictly in order, even when an earlier one is slower", async () => {
    const queue = createChatMessageQueue();
    const order: number[] = [];

    const first = queue.enqueue("chat-1", async () => {
      await delay(30);
      order.push(1);
    });
    const second = queue.enqueue("chat-1", async () => {
      await delay(5);
      order.push(2);
    });
    const third = queue.enqueue("chat-1", async () => {
      order.push(3);
    });

    await Promise.all([first, second, third]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("runs tasks for different chats concurrently, not serialized against each other", async () => {
    const queue = createChatMessageQueue();
    const order: string[] = [];

    const chatA = queue.enqueue("chat-a", async () => {
      await delay(30);
      order.push("a-done");
    });
    const chatB = queue.enqueue("chat-b", async () => {
      order.push("b-done");
    });

    await Promise.all([chatA, chatB]);
    // chat-b's fast task should finish before chat-a's slow one, proving
    // they ran concurrently rather than through one shared queue.
    expect(order).toEqual(["b-done", "a-done"]);
  });

  it("a task that throws does not block later messages in the same chat from running", async () => {
    const queue = createChatMessageQueue();
    const order: string[] = [];

    const failing = queue.enqueue("chat-1", async () => {
      order.push("first-ran");
      throw new Error("simulated turn failure");
    });
    const after = queue.enqueue("chat-1", async () => {
      order.push("second-ran");
    });

    await expect(failing).rejects.toThrow("simulated turn failure");
    await after;
    expect(order).toEqual(["first-ran", "second-ran"]);
  });

  it("the caller's own await still observes the real failure, even though the chain itself survives it", async () => {
    const queue = createChatMessageQueue();
    const result = queue.enqueue("chat-1", async () => {
      throw new Error("boom");
    });
    await expect(result).rejects.toThrow("boom");
  });
});
