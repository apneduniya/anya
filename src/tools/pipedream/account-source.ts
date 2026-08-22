/**
 * The one real `McpAccountSource` adapter (`tools/accounts/types.ts`) —
 * every Pipedream-specific request shape (`x-pd-app-slug` headers, connect-
 * token minting) stays entirely inside this file, never leaking into
 * `agent/capabilities.ts`/`agent/turn.ts`, which only ever see the generic
 * port after this refactor (plan 0005 Phase 6, PR1).
 *
 * `resolvePipedreamSessionTools` is a **pure relocation, not a rewrite** —
 * byte-for-byte the same classify → resolve-scope → visibility-check →
 * qualify loop that used to live in `agent/capabilities.ts`, moved here
 * because classifying a Pipedream tool and resolving a Pipedream
 * connection's scope are Pipedream-specific business logic, not something
 * a vendor-agnostic module should call directly (the exact "vendor type
 * crosses a module boundary" rule 11 exists to prevent). Its own unit
 * tests moved with it, unchanged, to `account-source.test.ts`.
 *
 * `createPipedreamAccountSource` is the actual port implementation: it adds
 * the DB loading (`loadActiveConnections`/`loadCachedTools`/
 * `loadConnectionScopes`) and token-minting that used to live inline in
 * `agent/turn.ts`, so `McpAccountSource.resolveSessionTools` is a single
 * call from the caller's point of view.
 */
import type { McpServerConfig } from "@rocky-proxy/sdk";
import type { Db } from "../../db/index.js";
import type { Clock } from "../../lib/time.js";
import type { Logger } from "../../lib/logger.js";
import { qualifyMcpTool } from "../../agent/capabilities.js";
import type { Asker, TurnScope } from "../../scope/types.js";
import { visibleTo } from "../../scope/visible.js";
import type { McpAccountSource, SessionToolConfig } from "../accounts/types.js";
import {
  buildPipedreamMcpServerConfig,
  externalUserIdFor,
  pipedreamServerName,
  type PipedreamConfig,
} from "./index.js";
import { loadActiveConnections, loadCachedTools, loadConnectionScopes } from "./repository.js";
import {
  isShareableConnectionScope,
  resolveConnectionScope,
  type ConnectionScopeRow,
} from "./scope.js";
import type { SyncResult } from "./sync.js";
import { classifyPipedreamTool, type PipedreamToolAnnotations } from "./tool-classification.js";

/** One connection's data, already loaded from the database by the caller
 * (`resolveSessionTools` below, alongside `groupJids`/`roleTierIds` — the
 * same fresh-per-turn reasoning applies: a revoked connection or a widened
 * scope must take effect on the very next message). Kept as plain data so
 * {@link resolvePipedreamSessionTools} stays pure and unit-testable without
 * a database, matching this module's own header note. */
export interface PipedreamConnectionData {
  readonly connectionId: string;
  readonly appSlug: string;
  readonly connectorJid: Asker["jid"];
  readonly scopes: readonly ConnectionScopeRow[];
  readonly tools: readonly {
    readonly toolName: string;
    readonly annotations: PipedreamToolAnnotations | null;
  }[];
}

/**
 * Layer 1 (server omission) + layer 2 (`permittedTools`/`preApprovedTools`
 * restriction), generalised from one hardcoded vendor (Notion) to however
 * many Pipedream connections this organization currently has active.
 *
 * One server is mounted **per connection**, not per app — a member's personal
 * Gmail and the chapter's shared Gmail are two distinct connections of the
 * same `appSlug` and must never collapse into one server name, or whichever
 * connection happened to load last would silently win (plan 0003 §5, edge
 * case 9). Each tool within each connection is independently checked against
 * that connection's own resolved scope for this asker and this room — a
 * connection with zero visible tools is omitted entirely (layer 1), exactly
 * like the Notion server used to be omitted when no capability covered it.
 *
 * `buildServerConfig` is a callback rather than this function importing
 * `tools/pipedream/index.ts`'s config builder directly, so the actual
 * Pipedream client config, minted access token, and `NODE_ENV` resolution —
 * all of them async or environment-reading concerns — stay in
 * `createPipedreamAccountSource` below, and this function stays a pure
 * function of its inputs, testable with a fake builder.
 */
export function resolvePipedreamSessionTools(
  connections: readonly PipedreamConnectionData[],
  asker: Asker,
  turn: TurnScope,
  buildServerConfig: (target: {
    readonly appSlug: string;
    readonly externalUserId: string;
  }) => McpServerConfig,
): SessionToolConfig {
  const mcpServers: Record<string, McpServerConfig> = {};
  const permittedTools: string[] = [];
  const preApprovedTools: string[] = [];

  for (const connection of connections) {
    const serverName = pipedreamServerName(connection.connectionId);
    let visibleCount = 0;

    for (const tool of connection.tools) {
      const classification = classifyPipedreamTool(
        connection.appSlug,
        tool.toolName,
        tool.annotations,
      );
      const resolvedScope = resolveConnectionScope(
        connection.scopes,
        tool.toolName,
        classification,
        connection.connectorJid,
      );
      // Defence in depth: scope-setting is meant to refuse `internal`
      // already (`tools/pipedream/scope.ts`'s `isShareableConnectionScope`),
      // but re-checking here costs nothing and means a bug in that refusal
      // cannot turn into a mounted tool.
      if (!isShareableConnectionScope(resolvedScope)) continue;
      if (!visibleTo(asker, turn, resolvedScope)) continue;

      const qualified = qualifyMcpTool(serverName, tool.toolName);
      permittedTools.push(qualified);
      if (classification === "read") preApprovedTools.push(qualified);
      visibleCount += 1;
    }

    if (visibleCount === 0) continue;
    mcpServers[serverName] = buildServerConfig({
      appSlug: connection.appSlug,
      externalUserId: externalUserIdFor(connection.connectionId),
    });
  }

  return { mcpServers, permittedTools, preApprovedTools };
}

const EMPTY_SESSION_TOOLS: SessionToolConfig = {
  mcpServers: {},
  permittedTools: [],
  preApprovedTools: [],
};

/**
 * Constructs the one real `McpAccountSource` — called once, at the
 * composition root (`src/index.ts`), with whatever config/secrets it needs
 * closed over. Nothing downstream of this ever sees a `PipedreamConfig`,
 * a bearer token, or `NODE_ENV`.
 *
 * `refreshAppToolCache`/`clock` follow `mintToken`'s own existing DI
 * pattern (injected, not imported from `sync.js` directly) rather than a
 * new exception to it.
 */
export function createPipedreamAccountSource(
  config: PipedreamConfig,
  mintToken: (config: PipedreamConfig) => Promise<string>,
  refreshAppToolCache: (
    db: Db,
    clock: Clock,
    config: PipedreamConfig,
    appSlug: string,
    log: Logger,
  ) => Promise<SyncResult>,
  clock: Clock,
  nodeEnv: string,
  log: Logger,
): McpAccountSource {
  // Scoped to this one constructed instance (created once, at boot, per
  // deployment) rather than module-global — persists for the process's
  // whole lifetime, same reasoning `message-volume.ts`'s in-memory
  // cooldown state already documents for the identical tradeoff (resets
  // on restart, not shared across instances — disclosed, not a hard
  // guarantee). See the self-heal loop below for why this exists.
  const lastHealAttemptAt = new Map<string, number>();
  const HEAL_COOLDOWN_MS = 5 * 60_000;

  return {
    async resolveSessionTools(
      db: Db,
      organizationId: string,
      asker: Asker,
      turn: TurnScope,
    ): Promise<SessionToolConfig> {
      // Wrapped the same way every other optional server in `agent/turn.ts`
      // is: Pipedream being unreachable must degrade this turn to no
      // third-party tools, never fail the whole turn (plan 0003 §5, edge
      // case 13 — "every integration dies at once" is the accepted cost of
      // the broker, but it must not also take down memory recall and the
      // reply itself).
      let connections: readonly PipedreamConnectionData[] = [];
      let token: string | null = null;
      try {
        const activeConnections = await loadActiveConnections(db, organizationId);
        log.debug(
          { organizationId, activeConnectionCount: activeConnections.length },
          "pipedream account source: loaded this organization's active connections for the turn",
        );
        if (activeConnections.length > 0) {
          token = await mintToken(config);

          // Load every *distinct app's* cached tools, concurrently (found in
          // review: an earlier version loaded them one at a time, a real
          // latency regression on this hot per-turn path for no benefit).
          const distinctAppSlugs = [...new Set(activeConnections.map((c) => c.appSlug))];
          const toolsByAppSlug = new Map<
            string,
            readonly { toolName: string; annotations: PipedreamToolAnnotations | null }[]
          >(
            await Promise.all(
              distinctAppSlugs.map(
                async (appSlug) => [appSlug, await loadCachedTools(db, appSlug)] as const,
              ),
            ),
          );

          // Self-heal an empty cache — without this, a connection's tools
          // stay permanently unmounted for as long as it takes one of three
          // *out-of-band* mechanisms (connect_app's own refresh, the
          // 6-hourly systemd timer, an operator running
          // `pnpm sync:pipedream-tools` by hand) to catch up. This is the
          // one path every connection's tools are actually resolved
          // through, so healing here removes the *need* for the other
          // three to be perfect.
          //
          // **Fire-and-forget, never awaited — rewritten in review after an
          // earlier, awaited version added up to 4 real seconds of latency
          // to every reply for any turn touching an empty-cache app.** That
          // version's own comment claimed a timed-out refresh "doesn't
          // meaningfully delay the reply," which was simply wrong for a
          // synchronous WhatsApp turn — this is the correction, not a
          // disclosed tradeoff. This turn answers with whatever's already
          // cached for these apps (nothing, for a freshly-empty one); a
          // successful heal becomes visible starting with the *next* turn
          // that calls `resolveSessionTools`, the same way `connect_app`'s
          // own background refresh already works. Trading "may take one
          // extra turn to show up" for "never adds real network latency to
          // a reply" is the same contract this port already promises
          // elsewhere ("must degrade this turn to no third-party tools,
          // never fail the whole turn").
          //
          // Simplification this rewrite gets for free: no re-read is needed
          // (nothing this turn waits on the heal's result), which also
          // means no per-app try/catch is needed to stop a healing failure
          // from reaching `resolveSessionTools`'s own outer try/catch —
          // fire-and-forget code is structurally outside that call chain.
          // Both existed as real, separately-reviewed fixes in the previous
          // (awaited) version of this function; removed here because the
          // restructure that fixes the latency problem removes the failure
          // mode they were patching, not because either fix was wrong.
          //
          // Dedup by app slug (not by connection) and the cooldown both
          // still matter here exactly as before: two connections to the
          // *same* app must still not fire two concurrent background
          // refreshes for it (still the same unique-constraint race a
          // duplicate `refreshAppToolCache` call risked), and an app stuck
          // empty for a real reason (a misspelled `appSlug`, an app that
          // legitimately exposes zero tools, an outage) must still not
          // retry a full mint-token-plus-`tools/list` round trip on every
          // single future turn forever.
          for (const appSlug of distinctAppSlugs) {
            if (toolsByAppSlug.get(appSlug)?.length !== 0) continue;

            const lastAttempt = lastHealAttemptAt.get(appSlug);
            const attemptedAt = clock().getTime();
            if (lastAttempt !== undefined && attemptedAt - lastAttempt < HEAL_COOLDOWN_MS) {
              log.debug(
                { appSlug, msSinceLastAttempt: attemptedAt - lastAttempt },
                "pipedream account source: self-heal skipped — still within cooldown from a recent attempt",
              );
              continue;
            }
            lastHealAttemptAt.set(appSlug, attemptedAt);

            // 4s bound is for the background attempt's own sake (never let
            // one hung app tie up a timer forever), not for this turn's
            // latency — this turn never waits on it either way.
            void Promise.race([
              refreshAppToolCache(db, clock, config, appSlug, log),
              new Promise((_resolve, reject) =>
                setTimeout(() => reject(new Error("self-heal refresh timed out after 4s")), 4000),
              ),
            ]).catch((refreshErr: unknown) => {
              log.warn(
                { err: refreshErr, appSlug },
                "pipedream account source: background self-heal refresh failed or timed out",
              );
            });
          }

          connections = await Promise.all(
            activeConnections.map(async (connection) => {
              const cached = toolsByAppSlug.get(connection.appSlug) ?? [];
              return {
                connectionId: connection.id,
                appSlug: connection.appSlug,
                connectorJid: connection.connectorJid,
                scopes: await loadConnectionScopes(db, connection.id),
                tools: cached.map((t) => ({
                  toolName: t.toolName,
                  annotations: t.annotations,
                })),
              };
            }),
          );
        }
      } catch (err: unknown) {
        log.error(
          { err },
          "pipedream account source: failed to load connections for this turn — continuing with none",
        );
        return EMPTY_SESSION_TOOLS;
      }

      if (token === null) return EMPTY_SESSION_TOOLS;
      const mintedToken = token;

      // Found in review 2026-08-14: this call used to sit *outside* the
      // try/catch above, so a synchronous throw from
      // `buildPipedreamMcpServerConfig` (its own `resolveEnvironment` throws
      // a plain `Error` on a real, realistic misconfiguration — a deployed
      // `PIPEDREAM_ENVIRONMENT` that doesn't match `NODE_ENV`, edge case 10)
      // propagated straight out of `resolveSessionTools`, contradicting this
      // port's own contract (`types.ts`: "degrades to an empty
      // `SessionToolConfig` on any failure... never throws") and AGENTS.md's
      // claim that a Pipedream outage/misconfiguration degrades gracefully
      // rather than failing the whole turn.
      try {
        const resolved = resolvePipedreamSessionTools(connections, asker, turn, (target) =>
          buildPipedreamMcpServerConfig(config, mintedToken, target, nodeEnv),
        );
        log.debug(
          {
            organizationId,
            mountedServerCount: Object.keys(resolved.mcpServers).length,
            permittedToolCount: resolved.permittedTools.length,
            preApprovedToolCount: resolved.preApprovedTools.length,
          },
          "pipedream account source: resolved this turn's session tool surface",
        );
        return resolved;
      } catch (err: unknown) {
        log.error(
          { err },
          "pipedream account source: failed to resolve this turn's session tools — continuing with none",
        );
        return EMPTY_SESSION_TOOLS;
      }
    },
  };
}
