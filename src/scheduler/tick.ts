/**
 * The scheduler's one entry point (plan 0004) — polled periodically from
 * `src/index.ts`/`scripts/mock-whatsapp.ts`, never itself a long-running
 * timer per automation. Level-triggered and idempotent (core rule 10): each
 * tick asks "what's due right now" fresh from the database, it never
 * consumes a change queue of its own.
 *
 * **Generalized 2026-08-14 (plan 0005 Phase 1, plumbing-only per your own
 * decision — the actual first `src/rules/` rule is a separate, deferred
 * decision, not folded into this refactor).** `runSchedulerTick`'s core loop
 * is now trigger-kind-agnostic: it polls a list of `TickSource`s, each
 * responsible for finding its own due work and handing back already-
 * claimable/fireable `DueItem`s. `automationsTickSource` below is the one
 * real source today, reproducing the exact same two-trigger-kind logic
 * (`schedule`/`event`) this file always had — zero business-logic change,
 * zero automation-visible behavior difference. A future `src/rules/` system
 * registers as a second `TickSource` later, against this same claim/
 * idempotency machinery, without this file needing to change shape again.
 * `sources` defaults to `[automationsTickSource]`, so every existing caller
 * (`src/index.ts`, `scripts/mock-whatsapp.ts`, `tick.live.test.ts`) keeps
 * working unchanged by construction — none of them names `SchedulerTickDeps`
 * or passes a `sources` argument today.
 *
 * Two trigger kinds, two due-checks, both still inside `automationsTickSource`:
 * - `"schedule"`: `croner`'s `nextRun` computed from `lastRunAt` (or
 *   `createdAt` if it has never fired) — due the moment that's `<= now`.
 * - `"event"`: due whenever a still-`processedAt IS NULL` row exists in
 *   `automation_events` matching this automation's own `source` tag.
 *
 * Every claim is a guarded conditional update (`repository.ts`'s
 * `claimScheduleRun`/`claimEvent`) so two overlapping ticks can't both fire
 * the same thing.
 */
import { Cron } from "croner";
import type { Db } from "../db/index.js";
import {
  runAutomationTurn,
  type AutomationTurnDeps,
} from "../agent/automation-turn.js";
import {
  claimEvent,
  claimOnceRun,
  claimScheduleRun,
  loadActiveAutomations,
  loadPendingEvents,
  recordRunComplete,
  recordRunStart,
  type Automation,
} from "../tools/automations/repository.js";

export interface SchedulerTickDeps extends AutomationTurnDeps {
  readonly organizationId: string;
}

/**
 * One already-found piece of due work, resolved to the point of being
 * claimable — a `TickSource` decides *what* is due; a `DueItem` is *one*
 * of those things, closed over whatever identifies it to its own source.
 */
export interface DueItem {
  /** Attempts to claim this item. `false` means another tick (or another
   * process polling the same database) already won it — `fire` must not
   * be called in that case. */
  claim(): Promise<boolean>;
  /** Only ever called after `claim()` returns `true`. Must not throw in a
   * way that stops the rest of this tick's other due items from running —
   * each `TickSource` is responsible for catching its own firing errors,
   * the same way `runOneFiring` below already does for automations. */
  fire(): Promise<void>;
}

/** One independent, self-contained poller — "what's due, and how do I
 * claim/fire it" — registered into `runSchedulerTick`'s core loop. Sources
 * are deliberately independent of each other (each loads its own candidates)
 * rather than sharing a single upstream query, since a future non-
 * automations source has no reason to share automations' own data at all. */
export interface TickSource {
  findDue(deps: SchedulerTickDeps, now: Date): Promise<readonly DueItem[]>;
}

function nextScheduledRun(cron: string, since: Date): Date | null {
  return new Cron(cron).nextRun(since);
}

/**
 * The earliest upcoming due time across every active `"schedule"`-kind
 * automation (recurring `cron` or one-shot `runAt`) — `null` if there are
 * none, or none of them resolve to a real future/current time. Feeds
 * `waker.ts`'s dynamic wake-up (`index.ts`): after every tick, and after
 * every `create_automation` call, this is what decides whether to wake the
 * scheduler sooner than the next coarse poll.
 *
 * Deliberately excludes `"event"`-kind automations (including `watch`
 * ones): an external event's arrival time is inherently unpredictable, so
 * there is no future timestamp to precompute for it — a `watch` match wakes
 * the scheduler itself, immediately, from `agent/handle-message.ts`, rather
 * than through this function.
 *
 * A second, independent query from the tick's own `findDue` — accepted
 * duplication rather than threading the already-loaded list through the
 * generic `TickSource` interface, which exists to support a future
 * `src/rules/` source that has no reason to share automations' own data.
 * The automation count per organization is small enough that this costs
 * nothing worth avoiding that generality for.
 */
export async function computeNextAutomationWake(
  db: Db,
  organizationId: string,
): Promise<Date | null> {
  const active = await loadActiveAutomations(db, organizationId);
  let earliest: Date | null = null;

  for (const automation of active) {
    if (automation.triggerKind !== "schedule") continue;
    const config = automation.triggerConfig;

    let candidate: Date | null = null;
    if ("runAt" in config) {
      const at = new Date(config.runAt);
      if (!Number.isNaN(at.getTime())) candidate = at;
    } else if ("cron" in config) {
      try {
        candidate = nextScheduledRun(
          config.cron,
          automation.lastRunAt ?? automation.createdAt,
        );
      } catch {
        candidate = null; // an invalid cron here is `findDue`'s own problem to log; this just skips it
      }
    }

    if (candidate && (earliest === null || candidate < earliest)) {
      earliest = candidate;
    }
  }

  return earliest;
}

async function runOneFiring(
  deps: SchedulerTickDeps,
  automation: Automation,
  eventId: string | null,
  triggerDescription: string,
  rawPayload: unknown | null,
): Promise<void> {
  const runId = await recordRunStart(deps.db, {
    automationId: automation.id,
    eventId,
  });
  try {
    const result = await runAutomationTurn(deps, automation, {
      triggerDescription,
      rawPayload,
    });
    await recordRunComplete(deps.db, deps.clock, runId, {
      outcome: result.isError ? "error" : "success",
      memoryId: result.createdMemoryIds[0] ?? null,
      errorDetail: result.errorDetail,
    });
    deps.log.info(
      {
        automationId: automation.id,
        runId,
        outcome: result.isError ? "error" : "success",
        createdMemoryCount: result.createdMemoryIds.length,
      },
      "scheduler: firing completed",
    );
  } catch (err: unknown) {
    deps.log.error(
      { err, automationId: automation.id },
      "scheduler: firing threw before completing",
    );
    await recordRunComplete(deps.db, deps.clock, runId, {
      outcome: "error",
      memoryId: null,
      errorDetail: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The one real `TickSource` today — every automation, both trigger kinds,
 * exactly as this file has always polled them. `findDue` mirrors the
 * pre-refactor `runSchedulerTick` body precisely: same queries, same
 * ordering, same skip conditions — restructured to hand back `DueItem`s
 * instead of claiming/firing inline, not reasoned about differently.
 */
export const automationsTickSource: TickSource = {
  async findDue(deps, now) {
    const active = await loadActiveAutomations(deps.db, deps.organizationId);
    const due: DueItem[] = [];

    for (const automation of active) {
      if (automation.triggerKind === "schedule") {
        const config = automation.triggerConfig;

        if ("runAt" in config) {
          // One-shot: due once its single timestamp has passed, never again —
          // `claimOnceRun` revokes in the same guarded update that records
          // the run, so there is no "next" run to compute.
          const at = new Date(config.runAt);
          if (Number.isNaN(at.getTime()) || at > now) continue;
          due.push({
            claim: () => claimOnceRun(deps.db, deps.clock, automation.id),
            fire: () =>
              runOneFiring(deps, automation, null, "One-time run", null),
          });
          continue;
        }

        if (!("cron" in config)) continue;

        let next: Date | null;
        try {
          next = nextScheduledRun(
            config.cron,
            automation.lastRunAt ?? automation.createdAt,
          );
        } catch (err: unknown) {
          deps.log.error(
            { err, automationId: automation.id, cron: config.cron },
            "scheduler: invalid cron expression on an active automation — skipping",
          );
          continue;
        }
        if (next === null || next > now) continue;

        due.push({
          claim: () =>
            claimScheduleRun(
              deps.db,
              deps.clock,
              automation.id,
              automation.lastRunAt,
            ),
          fire: () =>
            runOneFiring(deps, automation, null, "Scheduled run", null),
        });
        continue;
      }

      // "event"
      const config = automation.triggerConfig;
      if (!("source" in config)) continue;

      const pending = await loadPendingEvents(
        deps.db,
        deps.organizationId,
        config.source,
      );
      for (const event of pending) {
        due.push({
          claim: () => claimEvent(deps.db, deps.clock, event.id),
          fire: () =>
            runOneFiring(
              deps,
              automation,
              event.id,
              `External event on "${config.source}"`,
              event.payload,
            ),
        });
      }
    }

    return due;
  },
};

const DEFAULT_TICK_SOURCES: readonly TickSource[] = [automationsTickSource];

/**
 * The generalized core loop: for each registered source, find what's due,
 * and claim-then-fire each item independently — a claim loss from another
 * concurrent tick simply skips that one item, never the rest.
 *
 * `sources` defaults to just automations, so this remains call-compatible
 * with every existing caller (none of which passes a second argument).
 */
export async function runSchedulerTick(
  deps: SchedulerTickDeps,
  sources: readonly TickSource[] = DEFAULT_TICK_SOURCES,
): Promise<void> {
  const now = deps.clock();

  for (const source of sources) {
    const due = await source.findDue(deps, now);
    deps.log.debug(
      { dueCount: due.length },
      "scheduler: tick source resolved its due items",
    );
    for (const item of due) {
      const claimed = await item.claim();
      if (!claimed) {
        deps.log.debug(
          {},
          "scheduler: lost the claim race for a due item to another concurrent tick",
        );
        continue; // another tick already won this firing
      }
      await item.fire();
    }
  }
}
