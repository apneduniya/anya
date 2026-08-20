/**
 * The `automations` / `automation_events` / `automation_runs` read/write
 * surface (plan 0004). `db`/`clock` are parameters, not imports
 * (agents/conventions/typescript.md).
 *
 * Every guarded-conditional-update here (`claimScheduleRun`, `claimEvent`)
 * follows the identical race-safety reasoning `agent/confirmation.ts`'s
 * `resolveConfirmation` already established: the scheduler's own tick runs
 * on a timer, nothing stops two ticks from overlapping if one runs long, and
 * an unguarded `UPDATE` would let both claim the same due automation or the
 * same pending event — one firing, double the effect.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../../db/index.js";
import {
  automationEvents,
  automationRuns,
  automations,
} from "../../db/schema.js";
import type { Clock } from "../../lib/time.js";
import type { GrantSubject } from "../../scope/types.js";
import type { Jid } from "../../transport/types.js";

export type AutomationTriggerConfig =
  | { readonly cron: string }
  /** A one-shot schedule — "remind the group in 2 hours". Still
   * `triggerKind: "schedule"` (no new DB enum value needed); distinguished
   * from the recurring `cron` case by which key is present. Fires at most
   * once: `scheduler/tick.ts`'s claim for this shape also revokes the
   * automation in the same guarded update, so it can never fire twice. */
  | { readonly runAt: string }
  /** `watch` is optional and marks a self-authored standing intent — "tell
   * me when X comes up in this group" — as opposed to a generic external-
   * system event feed. `source` is still the tag `automation_events` rows
   * are matched against either way; when `watch` is present, Anya's own
   * message-handling path (`agent/handle-message.ts`'s `checkWatchTriggers`)
   * is what writes those rows, keyed on a case-insensitive substring match
   * against `keyword`, instead of an external writer. */
  | {
      readonly source: string;
      readonly watch?: { readonly groupJid: string; readonly keyword: string };
    };

export interface Automation {
  readonly id: string;
  readonly organizationId: string;
  readonly ownerJid: Jid;
  readonly label: string;
  readonly triggerKind: "schedule" | "event";
  readonly triggerConfig: AutomationTriggerConfig;
  readonly instructions: string;
  readonly shareTargets: readonly GrantSubject[];
  readonly createdBy: Jid;
  readonly createdAt: Date;
  /** Fixed at creation, same as `shareTargets` — see `db/schema.ts`'s own
   * doc comment on `automations.postTarget`. `null` means this automation
   * never posts directly into a group; only `create_document` is mounted. */
  readonly postTarget: { readonly groupJid: Jid } | null;
  readonly revokedAt: Date | null;
  readonly lastRunAt: Date | null;
}

function toAutomation(row: typeof automations.$inferSelect): Automation {
  return {
    id: row.id,
    organizationId: row.organizationId,
    ownerJid: row.ownerJid as Jid,
    label: row.label,
    triggerKind: row.triggerKind,
    triggerConfig: row.triggerConfig,
    instructions: row.instructions,
    shareTargets: row.shareTargets.map(
      (t): GrantSubject =>
        t.kind === "person"
          ? { kind: "person", jid: t.jid as Jid }
          : t.kind === "role"
            ? { kind: "role", roleTierId: t.roleTierId }
            : { kind: "group", groupJid: t.groupJid as Jid },
    ),
    createdBy: row.createdBy as Jid,
    createdAt: row.createdAt,
    postTarget: row.postTarget
      ? { groupJid: row.postTarget.groupJid as Jid }
      : null,
    revokedAt: row.revokedAt,
    lastRunAt: row.lastRunAt,
  };
}

function shareTargetColumns(targets: readonly GrantSubject[]) {
  return targets.map((t) =>
    t.kind === "person"
      ? { kind: "person" as const, jid: t.jid }
      : t.kind === "role"
        ? { kind: "role" as const, roleTierId: t.roleTierId }
        : { kind: "group" as const, groupJid: t.groupJid },
  );
}

export async function createAutomation(
  db: Db,
  args: {
    readonly organizationId: string;
    readonly ownerJid: Jid;
    readonly label: string;
    readonly triggerKind: "schedule" | "event";
    readonly triggerConfig: AutomationTriggerConfig;
    readonly instructions: string;
    readonly shareTargets: readonly GrantSubject[];
    readonly createdBy: Jid;
    /** `null` (the default) means this automation never posts directly
     * into a group — see `Automation.postTarget`'s own doc comment. */
    readonly postTarget?: { readonly groupJid: Jid } | null;
  },
): Promise<Automation> {
  const [row] = await db
    .insert(automations)
    .values({
      organizationId: args.organizationId,
      ownerJid: args.ownerJid,
      label: args.label,
      triggerKind: args.triggerKind,
      triggerConfig: args.triggerConfig,
      instructions: args.instructions,
      shareTargets: shareTargetColumns(args.shareTargets),
      createdBy: args.createdBy,
      postTarget: args.postTarget ?? null,
    })
    .returning();
  if (!row) throw new Error("createAutomation: insert returned no row");
  return toAutomation(row);
}

/** Fresh per call, never cached — the scheduler tick and `list_connections`-
 * style listings both need the current, real set. */
export async function loadActiveAutomations(
  db: Db,
  organizationId: string,
): Promise<readonly Automation[]> {
  const rows = await db
    .select()
    .from(automations)
    .where(
      and(
        eq(automations.organizationId, organizationId),
        isNull(automations.revokedAt),
      ),
    );
  return rows.map(toAutomation);
}

/** Self-service only, mirroring `pipedreamConnections.revokeConnection`. */
export async function revokeAutomation(
  db: Db,
  clock: Clock,
  automationId: string,
  ownerJid: Jid,
): Promise<boolean> {
  const rows = await db
    .update(automations)
    .set({ revokedAt: clock() })
    .where(
      and(
        eq(automations.id, automationId),
        eq(automations.ownerJid, ownerJid),
        isNull(automations.revokedAt),
      ),
    )
    .returning({ id: automations.id });
  return rows.length > 0;
}

/**
 * Claims a schedule automation's due firing — guarded on `lastRunAt` still
 * matching what the caller read it as, so two overlapping ticks can't both
 * win the same firing. Returns `false` (no-op) if another tick already
 * claimed it since.
 */
export async function claimScheduleRun(
  db: Db,
  clock: Clock,
  automationId: string,
  expectedLastRunAt: Date | null,
): Promise<boolean> {
  const guard = expectedLastRunAt
    ? eq(automations.lastRunAt, expectedLastRunAt)
    : isNull(automations.lastRunAt);
  const rows = await db
    .update(automations)
    .set({ lastRunAt: clock() })
    .where(and(eq(automations.id, automationId), guard))
    .returning({ id: automations.id });
  return rows.length > 0;
}

/**
 * Claims a one-shot (`runAt`) automation's single firing — guarded on
 * `revokedAt` still being null, the same race-safety shape as
 * `claimScheduleRun`. Sets `revokedAt` in the same update as `lastRunAt`,
 * atomically, so a one-shot automation can never be claimed a second time —
 * unlike a recurring `cron` automation, there is no "next" run to leave open.
 */
export async function claimOnceRun(
  db: Db,
  clock: Clock,
  automationId: string,
): Promise<boolean> {
  const now = clock();
  const rows = await db
    .update(automations)
    .set({ lastRunAt: now, revokedAt: now })
    .where(and(eq(automations.id, automationId), isNull(automations.revokedAt)))
    .returning({ id: automations.id });
  return rows.length > 0;
}

/**
 * Every active "watch" automation currently scoped to this group — what
 * `agent/handle-message.ts`'s `checkWatchTriggers` scans against on every
 * inbound group message. Filtered to `triggerKind: "event"` rows whose
 * `triggerConfig.watch.groupJid` matches, in application code rather than a
 * JSONB path query: this table's row count per organization is small (a
 * handful of standing automations, not thousands), so a full scan-and-filter
 * costs nothing next to the message-handling work already happening on this
 * same inbound message, and it avoids a second, harder-to-read JSONB query
 * shape existing only for this one caller.
 */
export async function loadActiveWatchAutomations(
  db: Db,
  organizationId: string,
  groupJid: string,
): Promise<
  readonly {
    readonly automationId: string;
    readonly source: string;
    readonly keyword: string;
  }[]
> {
  const active = await loadActiveAutomations(db, organizationId);
  const watches: { automationId: string; source: string; keyword: string }[] =
    [];
  for (const automation of active) {
    if (automation.triggerKind !== "event") continue;
    const config = automation.triggerConfig;
    if (!("watch" in config) || !config.watch) continue;
    if (config.watch.groupJid !== groupJid) continue;
    watches.push({
      automationId: automation.id,
      source: config.source,
      keyword: config.watch.keyword,
    });
  }
  return watches;
}

export interface AutomationEvent {
  readonly id: string;
  readonly organizationId: string;
  readonly source: string;
  readonly payload: unknown;
  readonly receivedAt: Date;
}

/**
 * The one function an external writer (a hand-built Pipedream workflow,
 * a test) needs — see `db/schema.ts`'s own header note on why nothing in
 * this codebase calls this itself in production.
 */
export async function insertAutomationEvent(
  db: Db,
  args: {
    readonly organizationId: string;
    readonly source: string;
    readonly payload: unknown;
  },
): Promise<AutomationEvent> {
  const [row] = await db
    .insert(automationEvents)
    .values({
      organizationId: args.organizationId,
      source: args.source,
      payload: args.payload,
    })
    .returning();
  if (!row) throw new Error("insertAutomationEvent: insert returned no row");
  return row;
}

/**
 * `agent/handle-message.ts`'s one call into this module for every inbound
 * group message — the deterministic, no-model-involved check rule 1 requires
 * (matching a keyword is plain code, never a classifier's judgment call).
 * Cheap by construction: a handful of active watch automations per
 * organization, one case-insensitive substring check each, no LLM call.
 *
 * Deliberately no per-automation cooldown or rate limit yet — a keyword
 * appearing in ten messages in a row fires ten times. Disclosed, scoped gap
 * (`tools/automations/server.ts`'s own tool description already warns the
 * creator to "pick something specific enough"), not silently accepted risk.
 *
 * Returns whether any watch actually matched — `agent/handle-message.ts`
 * uses this to wake the scheduler (`scheduler/waker.ts`) immediately rather
 * than waiting for the next coarse poll, since a real match means a firing
 * is now genuinely due, not just possibly-due-soon.
 */
export async function checkWatchTriggers(
  db: Db,
  organizationId: string,
  args: {
    readonly chatId: string;
    readonly messageText: string;
    readonly senderJid: string;
    readonly sentAt: Date;
  },
): Promise<boolean> {
  const trimmed = args.messageText.trim();
  if (trimmed.length === 0) return false;

  const watches = await loadActiveWatchAutomations(
    db,
    organizationId,
    args.chatId,
  );
  if (watches.length === 0) return false;

  const haystack = trimmed.toLowerCase();
  let matched = false;
  for (const watch of watches) {
    if (!haystack.includes(watch.keyword)) continue;
    matched = true;
    await insertAutomationEvent(db, {
      organizationId,
      source: watch.source,
      payload: {
        matchedText: args.messageText,
        senderJid: args.senderJid,
        sentAt: args.sentAt.toISOString(),
      },
    });
  }
  return matched;
}

/** Every still-pending event for one source tag, oldest first — what the
 * scheduler feeds to an `"event"`-triggered automation's own firing. */
export async function loadPendingEvents(
  db: Db,
  organizationId: string,
  source: string,
): Promise<readonly AutomationEvent[]> {
  const rows = await db
    .select()
    .from(automationEvents)
    .where(
      and(
        eq(automationEvents.organizationId, organizationId),
        eq(automationEvents.source, source),
        isNull(automationEvents.processedAt),
      ),
    )
    .orderBy(automationEvents.receivedAt);
  return rows;
}

/** Guarded the same way `claimScheduleRun` is — an event consumed by one
 * firing must not also be picked up by another. */
export async function claimEvent(
  db: Db,
  clock: Clock,
  eventId: string,
): Promise<boolean> {
  const rows = await db
    .update(automationEvents)
    .set({ processedAt: clock() })
    .where(
      and(
        eq(automationEvents.id, eventId),
        isNull(automationEvents.processedAt),
      ),
    )
    .returning({ id: automationEvents.id });
  return rows.length > 0;
}

export async function recordRunStart(
  db: Db,
  args: { readonly automationId: string; readonly eventId: string | null },
): Promise<string> {
  const [row] = await db
    .insert(automationRuns)
    .values({ automationId: args.automationId, eventId: args.eventId })
    .returning({ id: automationRuns.id });
  if (!row) throw new Error("recordRunStart: insert returned no row");
  return row.id;
}

export async function recordRunComplete(
  db: Db,
  clock: Clock,
  runId: string,
  args: {
    readonly outcome: "success" | "error";
    readonly memoryId: string | null;
    readonly errorDetail: string | null;
  },
): Promise<void> {
  await db
    .update(automationRuns)
    .set({
      completedAt: clock(),
      outcome: args.outcome,
      memoryId: args.memoryId,
      errorDetail: args.errorDetail,
    })
    .where(eq(automationRuns.id, runId));
}
