/**
 * Pipedream's own API surface this codebase talks to before a session
 * exists: minting the client-credentials bearer token, listing one app's
 * live MCP tools (to populate `pipedream_tool_cache`), and creating a
 * Connect token/link for the connect flow (plan 0003 §3). Kept separate from
 * `index.ts`'s `McpServerConfig` builder, which is used *during* a session.
 *
 * **Live-verified 2026-08-13** against a real Pipedream account (project
 * `anya`, provisioned via `pd init connect`) — the first time anything in
 * this file ran against the real API rather than doc-derived assumptions.
 * Confirmed:
 *
 * - `mintAccessToken`'s endpoint, request shape, and `access_token` response
 *   field all matched what was assumed from docs.
 * - **`listAppTools` was hitting the wrong endpoint.** The REST
 *   `GET /v1/connect/{project_id}/actions` list this used to call returns
 *   Pipedream's own workflow-*component* catalog (`{key, name, version,
 *   configurableProps, description, componentType, stash}` — confirmed
 *   against `@pipedream/sdk`'s Fern-generated `Component` type), which
 *   **carries no `readOnlyHint`/`destructiveHint`/`idempotentHint` fields at
 *   all**. Real MCP `ToolAnnotations` only exist on the MCP protocol's own
 *   `tools/list` response — a live connection to `PIPEDREAM_MCP_ENDPOINT` via
 *   an actual MCP client, scoped by the same headers `index.ts`'s
 *   `buildPipedreamMcpServerConfig` already builds. Fixed below.
 * - Once fixed, live `tools/list` calls against five apps (notion, slack,
 *   google_sheets, gmail, github — 93 tools total) came back **100%
 *   annotated**, no absences at all. That is a materially better annotation
 *   result than `platform-research.md` §28.3's 12/24 measurement, which was
 *   against a *different* server entirely (`@notionhq/notion-mcp-server`,
 *   Notion's own official package) — not a contradiction, a different vendor.
 *   The `write`-default fallback in `tool-classification.ts` stays regardless:
 *   five apps is not proof every app is fully annotated, and the MCP spec's
 *   own untrusted-annotation posture doesn't change because one broker has
 *   been well-behaved so far.
 * - The connect-token endpoint (`createConnectToken` below) returned a real
 *   `ctok_…` token, a `connect_link_url` matching §28.5's documented shape,
 *   and an `expires_at` roughly **4 hours** out from creation — the lifetime
 *   plan 0003's open question #4 flagged as unverified. Still unconfirmed:
 *   whether the token is single-use (would need to actually complete a
 *   browser OAuth flow to observe).
 */
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PIPEDREAM_MCP_ENDPOINT, type PipedreamConfig } from "./index.js";

const TOKEN_ENDPOINT = "https://api.pipedream.com/v1/oauth/token";

/**
 * `POST https://api.pipedream.com/v1/oauth/token` with
 * `{ grant_type: "client_credentials", client_id, client_secret }` →
 * `{ access_token }`. Live-verified 2026-08-13 (see file header) — the
 * response is a JWT-shaped bearer token with no documented expiry, so this
 * mints a fresh token per call rather than caching one under an assumed TTL.
 */
const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
});

export async function mintAccessToken(
  config: Pick<PipedreamConfig, "clientId" | "clientSecret">,
): Promise<string> {
  const response = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }),
  });
  if (!response.ok) {
    throw new Error(
      `pipedream: token exchange failed with status ${response.status}`,
    );
  }
  // Never trust a third-party response shape without parsing it
  // (AGENTS.md) — a malformed or changed response fails loudly here rather
  // than handing an `undefined` bearer token to every subsequent call.
  const body = tokenResponseSchema.parse(await response.json());
  return body.access_token;
}

export interface PipedreamListedTool {
  readonly toolName: string;
  readonly description: string | null;
  readonly readOnlyHint: boolean | null;
  readonly destructiveHint: boolean | null;
  readonly idempotentHint: boolean | null;
}

/**
 * No real connected account is needed to list an app's tools — verified
 * live: an arbitrary, never-connected external user id lists the same tool
 * set as a real one. Fixed rather than random so repeated syncs are legible
 * in Pipedream's own dashboard as "the sync job," not forty-odd throwaway
 * identities.
 */
const TOOL_SYNC_EXTERNAL_USER_ID = "anya-tool-sync";

/**
 * Lists every tool Pipedream's hosted MCP endpoint currently exposes for one
 * app, by actually connecting an MCP client and calling the standard
 * `tools/list` method — never the REST `/actions` catalog, which does not
 * carry `ToolAnnotations` at all (file header). One short-lived connection
 * per call: this runs from `sync.ts`, on demand, never per-turn.
 */
export async function listAppTools(
  config: Pick<PipedreamConfig, "projectId" | "environment">,
  accessToken: string,
  appSlug: string,
): Promise<readonly PipedreamListedTool[]> {
  const client = new Client({ name: "anya-pipedream-sync", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(PIPEDREAM_MCP_ENDPOINT),
    {
      requestInit: {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "x-pd-project-id": config.projectId,
          "x-pd-environment": config.environment,
          "x-pd-external-user-id": TOOL_SYNC_EXTERNAL_USER_ID,
          "x-pd-app-slug": appSlug,
        },
      },
    },
  );

  // Same cast, same reason, as `tools/memory/server.live.test.ts`: the SDK's
  // concrete transport class is wider than its own `Transport` interface
  // under `exactOptionalPropertyTypes`, unrelated to anything here.
  await client.connect(
    transport as unknown as Parameters<typeof client.connect>[0],
  );
  try {
    const result = await client.listTools();
    return result.tools.map((tool) => ({
      toolName: tool.name,
      description: tool.description ?? null,
      readOnlyHint: tool.annotations?.readOnlyHint ?? null,
      destructiveHint: tool.annotations?.destructiveHint ?? null,
      idempotentHint: tool.annotations?.idempotentHint ?? null,
    }));
  } finally {
    await client.close();
  }
}

const createTokenResponseSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string().min(1),
  connect_link_url: z.string().min(1),
});

export interface ConnectToken {
  readonly token: string;
  readonly expiresAt: Date;
  /** Pipedream's own hosted connect page. Not yet scoped to one app —
   * `createConnectToken`'s request has no `app` field (confirmed against
   * `@pipedream/sdk`'s `CreateTokenOpts.Raw`), so the caller appends
   * `&app=<appSlug>` itself before handing this to anyone, matching the
   * shape `platform-research.md` §28.5 documents. **Capability-bearing: never
   * post into a group, DM only, to the entitled connector only.** */
  readonly connectLinkUrl: string;
}

/**
 * `POST https://api.pipedream.com/v1/connect/{project_id}/tokens` with
 * `{ external_user_id }` → `{ token, expires_at, connect_link_url }`.
 * Live-verified 2026-08-13 (file header): a real `ctok_…` token and a
 * connect link matching §28.5's documented shape, expiring roughly 4 hours
 * out.
 */
export async function createConnectToken(
  config: Pick<PipedreamConfig, "projectId" | "environment">,
  accessToken: string,
  externalUserId: string,
): Promise<ConnectToken> {
  const response = await fetch(
    `https://api.pipedream.com/v1/connect/${config.projectId}/tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "x-pd-environment": config.environment,
      },
      body: JSON.stringify({ external_user_id: externalUserId }),
    },
  );
  if (!response.ok) {
    throw new Error(
      `pipedream: connect token creation failed with status ${response.status}`,
    );
  }
  const body = createTokenResponseSchema.parse(await response.json());
  return {
    token: body.token,
    expiresAt: new Date(body.expires_at),
    connectLinkUrl: body.connect_link_url,
  };
}
