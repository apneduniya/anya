/**
 * The scheduler's one entry point (plan 0004) — polled periodically from
 * `src/index.ts`/`scripts/mock-whatsapp.ts`, never itself a long-running
 * timer per automation. Level-triggered and idempotent (core rule 10): each
 * tick asks "what's due right now" fresh from the database, it never
 * consumes a change queue of its own.
 *
 * Two trigger kinds, two due-checks:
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
import { runAutomationTurn, type AutomationTurnDeps } from "../agent/automation-turn.js";
import {
  claimEvent,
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

function nextScheduledRun(
  cron: string,
  since: Date,
): Date | null {
  return new Cron(cron).nextRun(since);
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

export async function runSchedulerTick(deps: SchedulerTickDeps): Promise<void> {
  const active = await loadActiveAutomations(deps.db, deps.organizationId);
  const now = deps.clock();

  for (const automation of active) {
    if (automation.triggerKind === "schedule") {
      const config = automation.triggerConfig;
      if (!("cron" in config)) continue;

      let next: Date | null;
      try {
        next = nextScheduledRun(config.cron, automation.lastRunAt ?? automation.createdAt);
      } catch (err: unknown) {
        deps.log.error(
          { err, automationId: automation.id, cron: config.cron },
          "scheduler: invalid cron expression on an active automation — skipping",
        );
        continue;
      }
      if (next === null || next > now) continue;

      const claimed = await claimScheduleRun(
        deps.db,
        deps.clock,
        automation.id,
        automation.lastRunAt,
      );
      if (!claimed) continue; // another tick already won this firing

      await runOneFiring(deps, automation, null, "Scheduled run", null);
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
      const claimed = await claimEvent(deps.db, deps.clock, event.id);
      if (!claimed) continue; // another tick already consumed this event

      await runOneFiring(
        deps,
        automation,
        event.id,
        `External event on "${config.source}"`,
        event.payload,
      );
    }
  }
}
