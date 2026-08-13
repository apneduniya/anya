/**
 * Pipedream's own REST API — token minting and tool listing — kept separate
 * from `index.ts`'s `McpServerConfig` builder because these calls happen
 * *before* a session exists (to populate `pipedream_tool_cache`), never during
 * one.
 *
 * **Nothing in this file has been executed against a live Pipedream account.**
 * No account exists to connect to yet (plan 0003). Every endpoint, field name,
 * and shape below was verified by fetching Pipedream's own developer docs —
 * `docs/research/platform-research.md` §28.5 (MCP endpoint/headers) and this
 * file's own inline citations for the two REST endpoints — never guessed. But
 * "read from docs" is exactly the category of risk ADR 0011 §4 was written
 * about: two independent doc-based research passes on the Notion package both
 * produced wrong tool names. Treat every shape here as unverified until
 * `scripts/inspect-mcp-tools.ts` (Phase 4) has actually connected once with
 * real credentials and the response has been diffed against what is parsed
 * here.
 */
import { z } from "zod";
import type { PipedreamConfig } from "./index.js";

const TOKEN_ENDPOINT = "https://api.pipedream.com/v1/oauth/token";

/**
 * Verified 2026-08-13 by fetching pipedream.com/docs/connect/mcp/developers:
 * `POST https://api.pipedream.com/v1/oauth/token` with
 * `{ grant_type: "client_credentials", client_id, client_secret }`.
 *
 * **Unverified:** the exact response field name for the token (assumed
 * `access_token` as the standard OAuth2 client-credentials shape, but the
 * fetched docs did not show the field explicitly) and the token's lifetime —
 * there is no documented expiry to cache against, so this mints a fresh token
 * per call rather than caching one under an assumed TTL. That is the safe
 * default until a real response has been seen; caching against a guessed
 * expiry would risk sending an expired bearer token and reading the failure as
 * something else.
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

/**
 * Verified 2026-08-13 by fetching pipedream.com/docs/connect/api-reference/
 * list-actions: `GET https://api.pipedream.com/v1/connect/{project_id}/
 * actions?app={appSlug}`, bearer-authenticated, paginated via `after`/`before`
 * cursors, response `{ data: [...], page_info: {...} }`.
 *
 * Every field is parsed as nullable/optional where the docs showed
 * "or null" — a broker aggregating thousands of third-party app integrations
 * is exactly the case where trusting a rigid schema is least safe.
 */
const toolAnnotationsSchema = z.object({
  readOnlyHint: z.boolean().nullable().optional(),
  destructiveHint: z.boolean().nullable().optional(),
  idempotentHint: z.boolean().nullable().optional(),
  openWorldHint: z.boolean().nullable().optional(),
  title: z.string().nullable().optional(),
});

const listActionsResponseSchema = z.object({
  data: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      description: z.string().nullable().optional(),
      component_type: z.string().nullable().optional(),
      annotations: toolAnnotationsSchema.nullable().optional(),
    }),
  ),
  page_info: z.object({
    count: z.number(),
    total_count: z.number(),
    start_cursor: z.string().nullable().optional(),
    end_cursor: z.string().nullable().optional(),
  }),
});

export interface PipedreamListedTool {
  readonly toolName: string;
  readonly description: string | null;
  readonly readOnlyHint: boolean | null;
  readonly destructiveHint: boolean | null;
  readonly idempotentHint: boolean | null;
}

/**
 * Lists every action Pipedream currently exposes for one app, following
 * pagination to completion. `key` is used as the tool name — Pipedream's own
 * `name` field docs show as a possibly-duplicated display label, while `key`
 * reads as the stable per-action identifier in the sampled shape; **this
 * assumption needs confirming against a real response**, since assuming the
 * wrong field here would silently misname every cached tool.
 */
export async function listAppTools(
  config: Pick<PipedreamConfig, "projectId" | "environment">,
  accessToken: string,
  appSlug: string,
): Promise<readonly PipedreamListedTool[]> {
  const tools: PipedreamListedTool[] = [];
  let after: string | undefined;

  for (;;) {
    const url = new URL(
      `https://api.pipedream.com/v1/connect/${config.projectId}/actions`,
    );
    url.searchParams.set("app", appSlug);
    if (after) url.searchParams.set("after", after);

    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "x-pd-environment": config.environment,
      },
    });
    if (!response.ok) {
      throw new Error(
        `pipedream: list-actions for "${appSlug}" failed with status ${response.status}`,
      );
    }

    const body = listActionsResponseSchema.parse(await response.json());
    for (const action of body.data) {
      tools.push({
        toolName: action.key,
        description: action.description ?? null,
        readOnlyHint: action.annotations?.readOnlyHint ?? null,
        destructiveHint: action.annotations?.destructiveHint ?? null,
        idempotentHint: action.annotations?.idempotentHint ?? null,
      });
    }

    if (!body.page_info.end_cursor || body.data.length === 0) break;
    after = body.page_info.end_cursor;
  }

  return tools;
}
