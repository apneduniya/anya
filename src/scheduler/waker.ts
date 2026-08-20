/**
 * The precision half of the scheduler (plan 0004 follow-up, 2026-08-20).
 *
 * Researched against how real systems solve this before building it: Temporal,
 * BullMQ, and Agenda.js all separate "how often do we poll" from "how precisely
 * do we fire" — a coarse poll exists only as a durability net (catches restarts
 * and newly-created work), while precision comes from computing the single
 * next-due wake-up and arming exactly one timer for that moment. OpenClaw
 * itself — this codebase's own reference competitor — uses the same `croner`
 * library Anya already depends on, and deliberately staggers cron jobs unless
 * an explicit `--exact` flag is passed, treating tight precision as an opt-in
 * cost rather than a default. Postgres `LISTEN`/`NOTIFY` and Neon's `pg_cron`
 * were both considered and rejected: `LISTEN` is fragile under connection
 * pooling and vanishes on disconnect (fine as a hint, never as the source of
 * truth), and `pg_cron` on Neon specifically requires disabling scale-to-zero
 * — a real cost tradeoff this deployment has no reason to take on for a
 * chapter-scale automation volume. None of the systems checked claim
 * sub-second accuracy, and this doesn't either.
 *
 * `runSchedulerTick` (`tick.ts`) remains the coarse poll and the sole source
 * of truth for what's actually due — this class only decides *when to ask
 * again sooner than the next scheduled poll*. It never claims or fires
 * anything itself.
 */
import type { Clock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";

/** A wake-up requested for a time already in the past (or within this many ms
 * of now) fires after this floor instead of immediately — avoids a tight
 * relight loop if `wakeAt`/`wakeNow` is called repeatedly in a hot path (e.g.
 * several watch-trigger matches on the same message). Small enough to be
 * imperceptible to a human waiting on a reminder. */
const MIN_DELAY_MS = 250;

export interface SchedulerWaker {
  /**
   * Ensures a wake-up happens at or before `at`. A no-op if a wake-up already
   * armed for an equal or sooner time exists — this method only ever *pulls
   * forward* the next wake, never pushes it back, so calling it with a later
   * time than what's already armed changes nothing.
   */
  wakeAt(at: Date): void;
  /** Shorthand for `wakeAt(now)` — used when something is known to be due
   * right now (a watch-trigger keyword just matched a real message). */
  wakeNow(): void;
  /** Cancels any armed wake-up. Idempotent. Call on shutdown so a held
   * timer doesn't keep the process alive — though the timer is also
   * `unref()`'d for the same reason as every other timer in `index.ts`. */
  stop(): void;
}

export interface SchedulerWakerDeps {
  readonly clock: Clock;
  readonly log: Logger;
  /** The callback to run when a wake-up fires — `index.ts`'s own `runTick`,
   * so a dynamic wake-up runs the exact same tick logic the coarse poll
   * does, never a second, divergent code path. */
  readonly onWake: () => void;
}

export function createSchedulerWaker(deps: SchedulerWakerDeps): SchedulerWaker {
  let timer: NodeJS.Timeout | null = null;
  // The *logical* target time this waker is armed for — compared against on
  // every `wakeAt` call to decide whether to pull the wake-up forward.
  // Deliberately separate from the timer's own (floor-clamped) delay: two
  // calls with times 10ms apart, both clamped to the same `MIN_DELAY_MS`
  // floor, must still correctly prefer whichever was logically sooner.
  let armedForMs: number | null = null;

  function clear(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    armedForMs = null;
  }

  // Named local functions rather than object-literal methods referencing
  // `this` — the returned object is handed around and its methods called
  // independently (`deps.scheduleWaker?.wakeNow()`), so a `this`-bound
  // implementation would silently break the moment a caller destructures or
  // passes a method reference around rather than calling it as `waker.x()`.
  function wakeAt(at: Date): void {
    const targetMs = at.getTime();
    if (armedForMs !== null && armedForMs <= targetMs) {
      // Already armed for an equal or sooner time — never push it later.
      return;
    }
    clear();
    const delayMs = Math.max(MIN_DELAY_MS, targetMs - deps.clock().getTime());
    armedForMs = targetMs;
    timer = setTimeout(() => {
      armedForMs = null;
      timer = null;
      deps.onWake();
    }, delayMs);
    // Same reasoning as every other background timer in `index.ts`: must
    // never be the thing keeping the process alive on its own.
    timer.unref();
    deps.log.debug({ delayMs }, "scheduler: dynamic wake-up armed");
  }

  function wakeNow(): void {
    wakeAt(deps.clock());
  }

  return { wakeAt, wakeNow, stop: clear };
}
