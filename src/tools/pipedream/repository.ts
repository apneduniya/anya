/**
 * The `pipedream_connections` / `pipedream_connection_scopes` /
 * `pipedream_tool_cache` read/write surface (plan 0003).
 *
 * `db` is a parameter, not an import (agents/conventions/typescript.md),
 * matching every other repository in this codebase.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../../db/index.js";
import {
  pipedreamConnectionScopes,
  pipedreamConnections,
  pipedreamToolCache,
} from "../../db/schema.js";
import type { Jid } from "../../transport/types.js";
import type { ConnectionScopeRow } from "./scope.js";
import type { PipedreamToolAnnotations } from "./tool-classification.js";

export interface PipedreamConnection {
  readonly id: string;
  readonly organizationId: string;
  readonly appSlug: string;
  readonly connectorJid: Jid;
}

/**
 * Every currently-active (`revokedAt IS NULL`) connection for an
 * organization, optionally narrowed to one app slug.
 *
 * Fresh per turn, never cached across turns — matching `identity/sync.ts`'s
 * `loadGroupMemberships` reasoning: a revoked connection must stop being
 * usable on the very next message, not whenever some other cache expires.
 */
export async function loadActiveConnections(
  db: Db,
  organizationId: string,
  appSlug?: string,
): Promise<readonly PipedreamConnection[]> {
  const rows = await db
    .select({
      id: pipedreamConnections.id,
      organizationId: pipedreamConnections.organizationId,
      appSlug: pipedreamConnections.appSlug,
      connectorJid: pipedreamConnections.connectorJid,
    })
    .from(pipedreamConnections)
    .where(
      appSlug === undefined
        ? and(
            eq(pipedreamConnections.organizationId, organizationId),
            isNull(pipedreamConnections.revokedAt),
          )
        : and(
            eq(pipedreamConnections.organizationId, organizationId),
            eq(pipedreamConnections.appSlug, appSlug),
            isNull(pipedreamConnections.revokedAt),
          ),
    );
  return rows.map((r) => ({ ...r, connectorJid: r.connectorJid as Jid }));
}

/**
 * One connection by id, active or not — `tools/connections/server.ts` needs
 * to check ownership (`connectorJid === callerJid`) before letting someone
 * change or revoke it, which `loadActiveConnections`'s org-wide listing
 * isn't shaped for.
 */
export async function loadConnectionById(
  db: Db,
  connectionId: string,
): Promise<PipedreamConnection | null> {
  const [row] = await db
    .select({
      id: pipedreamConnections.id,
      organizationId: pipedreamConnections.organizationId,
      appSlug: pipedreamConnections.appSlug,
      connectorJid: pipedreamConnections.connectorJid,
    })
    .from(pipedreamConnections)
    .where(eq(pipedreamConnections.id, connectionId));
  if (!row) return null;
  return { ...row, connectorJid: row.connectorJid as Jid };
}

export async function createConnection(
  db: Db,
  args: {
    readonly organizationId: string;
    readonly appSlug: string;
    readonly connectorJid: Jid;
  },
): Promise<PipedreamConnection> {
  const [row] = await db.insert(pipedreamConnections).values(args).returning();
  if (!row) throw new Error("createConnection: insert returned no row");
  return {
    id: row.id,
    organizationId: row.organizationId,
    appSlug: row.appSlug,
    connectorJid: row.connectorJid as Jid,
  };
}

/**
 * Tombstone, never a hard delete — same posture as `scope_grants.revokedAt`.
 * Scoped to the connector's own jid so revoking is self-service only, the same
 * absolute rule `forgetMemory` applies to a person's own record: nobody else's
 * `WHERE` clause reaches in and revokes a connection they do not own.
 */
export async function revokeConnection(
  db: Db,
  clock: () => Date,
  connectionId: string,
  connectorJid: Jid,
): Promise<boolean> {
  const rows = await db
    .update(pipedreamConnections)
    .set({ revokedAt: clock() })
    .where(
      and(
        eq(pipedreamConnections.id, connectionId),
        eq(pipedreamConnections.connectorJid, connectorJid),
        isNull(pipedreamConnections.revokedAt),
      ),
    )
    .returning({ id: pipedreamConnections.id });
  return rows.length > 0;
}

/**
 * The `manage_connections` counterpart to {@link revokeConnection} — revokes
 * any active connection in the organization, regardless of who owns it.
 * Scoped to `organizationId` rather than trusting a bare `connectionId`
 * alone, the same defence-in-depth every other admin action in this
 * codebase applies: a capability check upstream decides *whether* this may
 * be called at all, this is the second, independent check that it can only
 * reach a row in the caller's own organization.
 */
export async function revokeConnectionAsAdmin(
  db: Db,
  clock: () => Date,
  organizationId: string,
  connectionId: string,
): Promise<boolean> {
  const rows = await db
    .update(pipedreamConnections)
    .set({ revokedAt: clock() })
    .where(
      and(
        eq(pipedreamConnections.id, connectionId),
        eq(pipedreamConnections.organizationId, organizationId),
        isNull(pipedreamConnections.revokedAt),
      ),
    )
    .returning({ id: pipedreamConnections.id });
  return rows.length > 0;
}

/**
 * Hard delete — the one exception to this table's tombstone-only posture
 * (`revokeConnection`'s own doc comment). Only for `connect_app`'s own
 * rollback when the connect link itself failed to reach the connector's DM:
 * a row nobody was ever told about isn't history worth keeping, it's debris
 * from a step that didn't complete. Never call this to actually revoke a
 * connection someone has used — that path is `revokeConnection`.
 */
export async function deleteConnection(
  db: Db,
  connectionId: string,
): Promise<void> {
  await db
    .delete(pipedreamConnections)
    .where(eq(pipedreamConnections.id, connectionId));
}

export async function loadConnectionScopes(
  db: Db,
  connectionId: string,
): Promise<readonly ConnectionScopeRow[]> {
  const rows = await db
    .select({
      classification: pipedreamConnectionScopes.classification,
      toolName: pipedreamConnectionScopes.toolName,
      scope: pipedreamConnectionScopes.scope,
    })
    .from(pipedreamConnectionScopes)
    .where(eq(pipedreamConnectionScopes.connectionId, connectionId));
  return rows.map((r) => ({
    classification: r.classification as ConnectionScopeRow["classification"],
    toolName: r.toolName,
    scope: r.scope,
  }));
}

/** Which of the two mutually-exclusive scope-row shapes is being set —
 * a discriminated union rather than two nullable fields, so a call setting
 * both or neither cannot typecheck in the first place, instead of relying on
 * the database's `pipedream_connection_scopes_exactly_one` CHECK to catch it
 * at insert time. */
export type ConnectionScopeTarget =
  | {
      readonly kind: "classification";
      readonly classification: "read" | "write" | "immediate";
    }
  | { readonly kind: "tool"; readonly toolName: string };

/**
 * Sets exactly one scope row, replacing whatever previously matched the same
 * target so re-setting an existing default replaces it rather than
 * accumulating duplicate rows (the schema's unique indexes would reject a
 * plain insert-on-conflict here since they are partial indexes, not simple
 * composite ones).
 */
export async function setConnectionScope(
  db: Db,
  args: {
    readonly connectionId: string;
    readonly target: ConnectionScopeTarget;
    readonly scope: string;
    readonly setByJid: Jid;
    readonly reason: string | null;
  },
): Promise<void> {
  const { target } = args;
  await db.transaction(async (tx) => {
    await tx
      .delete(pipedreamConnectionScopes)
      .where(
        target.kind === "classification"
          ? and(
              eq(pipedreamConnectionScopes.connectionId, args.connectionId),
              eq(
                pipedreamConnectionScopes.classification,
                target.classification,
              ),
            )
          : and(
              eq(pipedreamConnectionScopes.connectionId, args.connectionId),
              eq(pipedreamConnectionScopes.toolName, target.toolName),
            ),
      );
    await tx.insert(pipedreamConnectionScopes).values({
      connectionId: args.connectionId,
      classification:
        target.kind === "classification" ? target.classification : null,
      toolName: target.kind === "tool" ? target.toolName : null,
      scope: args.scope,
      setByJid: args.setByJid,
      reason: args.reason,
    });
  });
}

export async function loadCachedTool(
  db: Db,
  appSlug: string,
  toolName: string,
): Promise<PipedreamToolAnnotations | null> {
  const [row] = await db
    .select({
      readOnlyHint: pipedreamToolCache.readOnlyHint,
      destructiveHint: pipedreamToolCache.destructiveHint,
      idempotentHint: pipedreamToolCache.idempotentHint,
    })
    .from(pipedreamToolCache)
    .where(
      and(
        eq(pipedreamToolCache.appSlug, appSlug),
        eq(pipedreamToolCache.toolName, toolName),
      ),
    );
  return row ?? null;
}

export interface CachedTool {
  readonly toolName: string;
  readonly annotations: PipedreamToolAnnotations;
}

/** Every cached tool for one app, name plus its annotations together — what
 * `agent/turn.ts` needs to build a connection's `PipedreamConnectionData` for
 * `resolvePipedreamSessionTools`. `loadCachedTool` above stays for the
 * single-tool case (nothing else needs it today, kept for symmetry with the
 * rest of this repository's per-row lookups). */
export async function loadCachedTools(
  db: Db,
  appSlug: string,
): Promise<readonly CachedTool[]> {
  const rows = await db
    .select({
      toolName: pipedreamToolCache.toolName,
      readOnlyHint: pipedreamToolCache.readOnlyHint,
      destructiveHint: pipedreamToolCache.destructiveHint,
      idempotentHint: pipedreamToolCache.idempotentHint,
    })
    .from(pipedreamToolCache)
    .where(eq(pipedreamToolCache.appSlug, appSlug));
  return rows.map((r) => ({
    toolName: r.toolName,
    annotations: {
      readOnlyHint: r.readOnlyHint,
      destructiveHint: r.destructiveHint,
      idempotentHint: r.idempotentHint,
    },
  }));
}

/**
 * Replaces the entire cached tool set for one app in a single transaction —
 * a tool Pipedream stopped exposing must stop being permitted, not linger from
 * a previous refresh, so this is a full replace rather than an upsert-only
 * merge.
 */
export async function replaceToolCache(
  db: Db,
  clock: () => Date,
  appSlug: string,
  tools: readonly {
    readonly toolName: string;
    readonly description: string | null;
    readonly readOnlyHint: boolean | null;
    readonly destructiveHint: boolean | null;
    readonly idempotentHint: boolean | null;
  }[],
): Promise<void> {
  const refreshedAt = clock();
  await db.transaction(async (tx) => {
    await tx
      .delete(pipedreamToolCache)
      .where(eq(pipedreamToolCache.appSlug, appSlug));
    if (tools.length === 0) return;
    await tx.insert(pipedreamToolCache).values(
      tools.map((t) => ({
        appSlug,
        toolName: t.toolName,
        description: t.description,
        readOnlyHint: t.readOnlyHint,
        destructiveHint: t.destructiveHint,
        idempotentHint: t.idempotentHint,
        refreshedAt,
      })),
    );
  });
}
