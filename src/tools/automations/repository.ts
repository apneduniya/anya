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
  | { readonly source: string };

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
      and(eq(automationEvents.id, eventId), isNull(automationEvents.processedAt)),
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
