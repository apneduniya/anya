/**
 * The `McpServerConfig` (from `@rocky-proxy/core`, re-exported by
 * `@rocky-proxy/sdk` — see `agents/conventions/vendor-adapters.md`: "Do NOT
 * wrap @rocky-proxy/sdk") for Pipedream's hosted Connect MCP endpoint (plan
 * 0003, replacing the per-app `tools/notion/` server).
 *
 * Verified against Pipedream's own developer docs
 * (`docs/research/platform-research.md` §28.5, sourced from
 * pipedream.com/docs/connect/mcp/developers): **one hosted endpoint for every
 * app**, `https://remote.mcp.pipedream.net/v3`, authenticated with an OAuth
 * client-credentials bearer token, and the specific app plus end-user reached
 * through headers rather than the URL — `x-pd-app-slug`,
 * `x-pd-external-user-id`, `x-pd-project-id`, `x-pd-environment`.
 *
 * **Not verified: an actual live call.** No Pipedream account exists to
 * connect to yet, so this config is built from documented shape only — the
 * same category of risk ADR 0011 §4 exists to close for real tool *names*
 * (two independent doc-based research passes on the Notion package both
 * produced wrong names). The header shape here should be treated with the
 * same suspicion until `scripts/inspect-mcp-tools.ts` has actually connected
 * once with real credentials and listed real tools.
 */
import type { McpServerConfig } from "@rocky-proxy/sdk";

export const PIPEDREAM_MCP_ENDPOINT = "https://remote.mcp.pipedream.net/v3";

export interface PipedreamConfig {
  /** OAuth client id/secret pair, exchanged for a bearer token — Pipedream's
   * own client-credentials flow, distinct from any end-user's OAuth to a
   * connected app. */
  readonly clientId: string;
  readonly clientSecret: string;
  readonly projectId: string;
  /** `"development"` or `"production"` — sent as `x-pd-environment`. Never
   * inferred from `NODE_ENV` implicitly: see `resolveEnvironment` below, which
   * makes the mismatch a hard failure rather than a silent wrong header
   * (plan 0003 §5, edge case 10). */
  readonly environment: "development" | "production";
}

/**
 * A minted bearer token for Pipedream's own API, distinct from any
 * end-user's connected-app credentials. Pipedream holds and refreshes those;
 * this is only the token that authenticates *this deployment* to Pipedream
 * itself.
 *
 * Left as a plain string alias rather than a class: the token is minted by
 * `client.ts`'s `mintAccessToken` (a real OAuth client-credentials exchange,
 * unverified — see that file's header) and is opaque to everything else in
 * this module.
 */
export type PipedreamAccessToken = string;

/**
 * Deterministic from the connection's own id — see `db/schema.ts`'s
 * `pipedreamConnections` header note on why this is a derived value rather
 * than a stored column, and why it must never be a `contacts.jid`: this
 * crosses to a third party (Pipedream), and a JID is a phone number.
 *
 * The single source of truth for this derivation — `agent/capabilities.ts`
 * (mounting a connection's tools mid-turn) and `tools/connections/server.ts`
 * (`connect_app`, minting the very first connect token for a new connection)
 * both call this, and they *must* agree: if the two ever derived the
 * external user id differently, a freshly connected account would show up
 * under one identity when authorizing and a different one when Anya later
 * tries to use it, and every tool call for that connection would look
 * unauthorized forever.
 */
export function externalUserIdFor(connectionId: string): string {
  return `anya_${connectionId}`;
}

export interface PipedreamAppTarget {
  readonly appSlug: string;
  /** What is sent as `x-pd-external-user-id`. **Never a WhatsApp JID** — this
   * header crosses to a third party, and a JID is a phone number
   * (`db/schema.ts`'s `pipedreamConnections` header note). Callers must derive
   * this from `pipedreamConnections.id`, never from a `contacts.jid`. */
  readonly externalUserId: string;
}

/**
 * Refuses to build a config for `"development"` in a production deployment or
 * vice versa, rather than trusting whatever `PipedreamConfig.environment`
 * says. `NODE_ENV` is this project's one existing signal for which
 * environment is actually running (`config/index.ts`); a config value that
 * disagrees with it is far more likely to be a stale `.env` than an
 * intentional override, and the wrong header here sends real member data
 * through Pipedream's development pipeline (plan 0003 §5, edge case 10).
 */
export function resolveEnvironment(
  configured: PipedreamConfig["environment"],
  nodeEnv: string,
): PipedreamConfig["environment"] {
  const expected = nodeEnv === "production" ? "production" : "development";
  if (configured !== expected) {
    throw new Error(
      `pipedream: configured environment "${configured}" does not match NODE_ENV "${nodeEnv}" (expected "${expected}") — refusing to build a server config rather than risk sending real data through the wrong Pipedream environment`,
    );
  }
  return configured;
}

/**
 * One server config per (app, external user) pair — never one server for
 * every connection, so that layer 1 (server omission, ADR 0011 §3) still
 * applies per connection: a connection whose tools are not visible to this
 * asker is simply never mounted, exactly like the Notion server used to be
 * omitted outright when no capability covered it.
 *
 * `nodeEnv` is required precisely so a caller cannot skip
 * `resolveEnvironment`'s check by calling this directly with an unvalidated
 * config.
 */
export function buildPipedreamMcpServerConfig(
  config: PipedreamConfig,
  token: PipedreamAccessToken,
  target: PipedreamAppTarget,
  nodeEnv: string,
): McpServerConfig {
  const environment = resolveEnvironment(config.environment, nodeEnv);
  return {
    type: "http",
    url: PIPEDREAM_MCP_ENDPOINT,
    headers: {
      Authorization: `Bearer ${token}`,
      "x-pd-project-id": config.projectId,
      "x-pd-environment": environment,
      "x-pd-external-user-id": target.externalUserId,
      "x-pd-app-slug": target.appSlug,
    },
  };
}

/** The server-name prefix every Pipedream-backed MCP server uses, so
 * `capabilities.ts`'s `mcpServerNameOf` can recognise one by pattern rather
 * than by a fixed list — connections are per-organization runtime data, not a
 * compile-time-known set of server names the way `notion`/`memory`/`archive`
 * were. */
export const PIPEDREAM_SERVER_PREFIX = "pipedream_";

/** The full server name for one connection. Embeds the connection id
 * (never the app slug alone) so two simultaneous connections of the same app
 * — a member's personal Gmail alongside the org's shared Gmail, both visible
 * to the same asker — mount as two distinct servers rather than colliding
 * (plan 0003 §5, edge case 9: which connection is used must be resolved by
 * code before the model ever sees a tool name, never left to the model to
 * pick between identically-named servers). */
export function pipedreamServerName(connectionId: string): string {
  return `${PIPEDREAM_SERVER_PREFIX}${connectionId}`;
}

/** The connection id embedded in a server name built by
 * {@link pipedreamServerName}, or `null` if this is not a Pipedream server
 * name at all. */
export function connectionIdFromServerName(serverName: string): string | null {
  if (!serverName.startsWith(PIPEDREAM_SERVER_PREFIX)) return null;
  return serverName.slice(PIPEDREAM_SERVER_PREFIX.length);
}
