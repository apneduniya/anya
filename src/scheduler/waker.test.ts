import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSchedulerWaker } from "./waker.js";
import { systemClock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";

const fakeLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger;

describe("createSchedulerWaker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires onWake after the requested delay", () => {
    const onWake = vi.fn();
    const waker = createSchedulerWaker({
      clock: systemClock,
      log: fakeLogger,
      onWake,
    });

    waker.wakeAt(new Date(Date.now() + 5000));
    vi.advanceTimersByTime(4999);
    expect(onWake).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it("clamps a past or near-immediate target to the minimum delay floor, never zero", () => {
    const onWake = vi.fn();
    const waker = createSchedulerWaker({
      clock: systemClock,
      log: fakeLogger,
      onWake,
    });

    waker.wakeAt(new Date(Date.now() - 10_000)); // already overdue
    vi.advanceTimersByTime(1);
    expect(onWake).not.toHaveBeenCalled(); // must not fire synchronously/immediately
    vi.advanceTimersByTime(500);
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it("wakeNow behaves exactly like wakeAt(now)", () => {
    const onWake = vi.fn();
    const waker = createSchedulerWaker({
      clock: systemClock,
      log: fakeLogger,
      onWake,
    });

    waker.wakeNow();
    vi.advanceTimersByTime(500);
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it("never pushes an already-armed sooner wake-up later", () => {
    const onWake = vi.fn();
    const waker = createSchedulerWaker({
      clock: systemClock,
      log: fakeLogger,
      onWake,
    });

    waker.wakeAt(new Date(Date.now() + 1000)); // armed for +1000ms
    waker.wakeAt(new Date(Date.now() + 10_000)); // later — must be ignored

    vi.advanceTimersByTime(1000);
    expect(onWake).toHaveBeenCalledTimes(1); // fired at the original, sooner time
  });

  it("pulls an already-armed later wake-up forward when a sooner one arrives", () => {
    const onWake = vi.fn();
    const waker = createSchedulerWaker({
      clock: systemClock,
      log: fakeLogger,
      onWake,
    });

    waker.wakeAt(new Date(Date.now() + 10_000));
    waker.wakeAt(new Date(Date.now() + 1000)); // sooner — must win

    vi.advanceTimersByTime(1000);
    expect(onWake).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(9000);
    expect(onWake).toHaveBeenCalledTimes(1); // the original +10s timer was really cancelled, not just superseded logically
  });

  it("stop() cancels a pending wake-up and onWake never fires", () => {
    const onWake = vi.fn();
    const waker = createSchedulerWaker({
      clock: systemClock,
      log: fakeLogger,
      onWake,
    });

    waker.wakeAt(new Date(Date.now() + 1000));
    waker.stop();
    vi.advanceTimersByTime(5000);
    expect(onWake).not.toHaveBeenCalled();
  });

  it("stop() is idempotent — calling it with nothing armed does not throw", () => {
    const waker = createSchedulerWaker({
      clock: systemClock,
      log: fakeLogger,
      onWake: vi.fn(),
    });
    expect(() => {
      waker.stop();
      waker.stop();
    }).not.toThrow();
  });

  it("can be re-armed after firing — supports repeated wake cycles, not just once", () => {
    const onWake = vi.fn();
    const waker = createSchedulerWaker({
      clock: systemClock,
      log: fakeLogger,
      onWake,
    });

    waker.wakeAt(new Date(Date.now() + 1000));
    vi.advanceTimersByTime(1000);
    expect(onWake).toHaveBeenCalledTimes(1);

    waker.wakeAt(new Date(Date.now() + 2000));
    vi.advanceTimersByTime(2000);
    expect(onWake).toHaveBeenCalledTimes(2);
  });

  it("a wake-up requested exactly equal to the currently-armed time is a no-op, not a re-arm", () => {
    const onWake = vi.fn();
    const waker = createSchedulerWaker({
      clock: systemClock,
      log: fakeLogger,
      onWake,
    });

    const at = new Date(Date.now() + 3000);
    waker.wakeAt(at);
    waker.wakeAt(at); // identical — must not reset/duplicate the timer
    vi.advanceTimersByTime(3000);
    expect(onWake).toHaveBeenCalledTimes(1);
  });
});
