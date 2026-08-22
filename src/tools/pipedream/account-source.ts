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

          // Load every *distinct app's* cached tools first (concurrently —
          // found in review: an earlier version of this loaded them one at
          // a time, a real latency regression on this hot per-turn path for
          // any org with several distinct connected apps, for no benefit
          // the self-heal logic below actually needed), then self-heal
          // whichever came back empty — once per app, not once per
          // connection. Found in review: refreshing per-connection let two
          // connections to the *same* app (the exact "two Gmail
          // connections" scenario this whole PR exists to fix) fire two
          // concurrent `refreshAppToolCache` calls, each a delete-then-
          // insert transaction against the same `(app_slug, tool_name)`
          // unique index — the second to commit threw a unique-constraint
          // violation, which the original version caught, logged, and gave
          // up on without ever re-reading the cache that its *sibling* had
          // just successfully written moments earlier.
          //
          // One map, updated in place after healing (found in review: an
          // earlier version kept a second, parallel map for healed results
          // plus a `??` fallback chain to read either — behaviourally
          // identical to writing the result back into this one map, with
          // less state for a future reader to reason about).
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
          const emptyAppSlugs = distinctAppSlugs.filter(
            (appSlug) => toolsByAppSlug.get(appSlug)?.length === 0,
          );

          await Promise.all(
            emptyAppSlugs.map(async (appSlug) => {
              // Self-heal on an empty cache, found in review: without this,
              // a connection's tools stay permanently unmounted for as long
              // as it takes one of three *out-of-band* mechanisms
              // (connect_app's own refresh, the 6-hourly systemd timer, an
              // operator running `pnpm sync:pipedream-tools` by hand) to
              // catch up — the exact 2026-08-22 incident, for any connection
              // any of those three doesn't happen to cover yet. This is the
              // one path every connection's tools are actually resolved
              // through, so healing here removes the *need* for the other
              // three to be perfect, rather than adding a fourth thing that
              // also has to remember to run.
              //
              // Cooldown, found in review: without one, an app that is
              // *legitimately* stuck empty (a misspelled `appSlug` nothing
              // validates against Pipedream's real catalog, an app that
              // genuinely exposes zero tools, or a real outage lasting
              // longer than one turn) would retry a full mint-token-plus-
              // `tools/list` round trip on *every single future turn*,
              // forever — a standing per-turn cost with no way to stop
              // short of an operator manually revoking the connection.
              //
              // Gates only the *refresh attempt*, never the re-read below
              // — caught in self-review before this ever shipped, tracing
              // the exact "layer a fix on a fix without re-reading the
              // whole block" pattern that caused two of the last three
              // rounds' regressions in this same function. The first
              // version of this cooldown `return`ed early on the whole
              // branch, which also skipped the re-read — meaning a
              // connection would stay "toolless" for the *entire* cooldown
              // window even if the cache had genuinely been populated
              // another way in the meantime (connect_app's own refresh, the
              // systemd timer, an operator running the sync script by
              // hand). The re-read is a cheap local DB query; there is no
              // reason the cooldown, which exists purely to bound the
              // *expensive network call*, should also block seeing data
              // that arrived through a different path.
              const lastAttempt = lastHealAttemptAt.get(appSlug);
              const now = clock().getTime();
              const withinCooldown = lastAttempt !== undefined && now - lastAttempt < HEAL_COOLDOWN_MS;
              if (withinCooldown) {
                log.debug(
                  { appSlug, msSinceLastAttempt: now - lastAttempt },
                  "pipedream account source: self-heal refresh skipped — still within cooldown, re-reading cache in case it was populated another way",
                );
              } else {
                lastHealAttemptAt.set(appSlug, now);
                // Timeout, found in review: without one, a genuine Pipedream
                // outage — the exact case `resolveSessionTools`'s own
                // existing contract ("must degrade this turn to no
                // third-party tools, never fail the whole turn") is meant to
                // survive — would instead hang every turn for every
                // connection with an empty cache on a live network call. 4s
                // is generous for a token mint plus one `tools/list` call
                // against a healthy endpoint, and short enough that a hung
                // one doesn't meaningfully delay the reply. Disclosed,
                // accepted gap: `Promise.race` doesn't cancel the loser, so
                // a refresh that eventually completes after the timeout
                // still commits its write in the background — harmless
                // (the next turn's re-read simply finds it), just not
                // truly cancelled.
                try {
                  await Promise.race([
                    refreshAppToolCache(db, clock, config, appSlug, log),
                    new Promise((_resolve, reject) =>
                      setTimeout(() => reject(new Error("self-heal refresh timed out after 4s")), 4000),
                    ),
                  ]);
                } catch (refreshErr: unknown) {
                  log.warn(
                    { err: refreshErr, appSlug },
                    "pipedream account source: self-heal refresh failed or timed out for an empty tool cache",
                  );
                }
              }
              // Re-read regardless of whether the refresh above ran, or if it did, whether it itself
              // succeeded — a unique-constraint failure from a *sibling*
              // connection's (or a concurrent *turn's*, in a different
              // chat's queue — message-queue.ts only serializes within one
              // chat) concurrent refresh of the same app means the data is
              // genuinely there now, just not written by this call. This
              // closes the cross-turn case in practice (the loser's
              // transaction only fails *after* the winner's has committed,
              // so this re-read sees it), but not in the strictest possible
              // sense — a losing re-read that lands in the microsecond
              // window before the winner's commit finalizes is still
              // theoretically possible. Disclosed rather than closed with a
              // real distributed lock (this codebase's own leader-election
              // already uses `pg_try_advisory_lock` for a comparable
              // problem, `src/db/index.ts`) — the window this leaves is
              // vanishingly small compared to the "however long it takes an
              // out-of-band mechanism to run" window this feature exists to
              // close, and worth revisiting only if ever actually observed.
              toolsByAppSlug.set(appSlug, await loadCachedTools(db, appSlug));
            }),
          );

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
