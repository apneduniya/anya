/**
 * The self-authored MCP server behind Anya's own management of Pipedream
 * connections (plan 0003 §3) — `connect_app` (start a new connection),
 * `list_connections`, `set_connection_scope`, and `revoke_connection`.
 *
 * Self-service by default, mirroring `pipedreamConnections.revokeConnection`'s
 * own existing rule: every tool checks `connectorJid === callerJid` and
 * refuses otherwise. `manage_connections` (plan 0003 §8, resolved) is the one
 * narrow admin override — it lets someone reach into *another* person's
 * connection to revoke it (an org lead pulling access from someone who left,
 * or shutting down a shared connection its owner can no longer manage) and
 * lets `list_connections` show every connection in the organization rather
 * than only the caller's own, since an admin cannot revoke a connection they
 * cannot first see. It grants nothing beyond that: `manage_connections` never
 * lets anyone else *use* a connection, `set_connection_scope` still only
 * changes for a connection the caller owns.
 *
 * `callerJid`/`organizationId`/`groupJids` are all closed over at
 * construction time from the actual turn, never accepted as tool
 * arguments — the same absolute rule every other self-authored server here
 * follows, and for the identical reason: a model that could pass either
 * could act with a different person's authority, or claim membership in a
 * group it is not actually in, no matter what the conversation claims.
 *
 * `mintPipedreamToken`/`createConnectToken` are injected, not imported from
 * `client.js` directly — same reasoning as `agent/turn.ts`'s own
 * `mintPipedreamToken` dependency: a real network call to Pipedream has no
 * place running inside a test that only wants to prove this server's
 * routing/authorization logic.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Db } from "../../db/index.js";
import {
  loadDisplayNames,
  resolveGroupTargetByLabel,
} from "../../identity/roles-repository.js";
import type { ResourceScope } from "../../scope/types.js";
import { serializeScope } from "../../scope/types.js";
import type { Jid } from "../../transport/types.js";
import type { WhatsAppTransport } from "../../transport/types.js";
import { externalUserIdFor, type PipedreamConfig } from "../pipedream/index.js";
import type { ConnectToken } from "../pipedream/client.js";
import {
  createConnection,
  deleteConnection,
  loadActiveConnections,
  loadConnectionById,
  loadConnectionScopes,
  revokeConnection,
  revokeConnectionAsAdmin,
  setConnectionScope,
} from "../pipedream/repository.js";
import {
  canWidenConnectionScope,
  isShareableConnectionScope,
} from "../pipedream/scope.js";

export const CONNECTIONS_MCP_SERVER_NAME = "connections";

export const CONNECTIONS_TOOL_NAMES = [
  "connect_app",
  "list_connections",
  "set_connection_scope",
  "revoke_connection",
] as const;

export interface ConnectionsToolServerInput {
  readonly db: Db;
  readonly callerJid: Jid;
  readonly organizationId: string;
  /** For `set_connection_scope`'s widen-to-group attenuation check
   * (`scope.ts`'s `canWidenConnectionScope`) — the same reasoning
   * `scope/grants.ts`'s rule 3 already applies to sharing a memory. */
  readonly groupJids: ReadonlySet<Jid>;
  /** Whether the caller holds `manage_connections` this turn — the one
   * admin override, letting `revoke_connection` reach someone else's
   * connection and `list_connections` show every connection in the
   * organization rather than only the caller's own. Resolved once by
   * `turn.ts` from the turn's already-resolved capability set, never
   * re-derived here — this server has no other route to "which
   * capabilities does this person hold." */
  readonly hasManageConnections: boolean;
  readonly pipedream: PipedreamConfig;
  readonly mintPipedreamToken: (config: PipedreamConfig) => Promise<string>;
  readonly createConnectToken: (
    config: Pick<PipedreamConfig, "projectId" | "environment">,
    accessToken: string,
    externalUserId: string,
  ) => Promise<ConnectToken>;
  /** What `connect_app` actually sends the connect link through — always to
   * `callerJid`, never `currentChatId`. The link is capability-bearing
   * (plan 0003 §5, edge case 4) and must never enter the model's own
   * context, let alone a group: this is a direct, out-of-band send, and the
   * tool's return value to the model is a confirmation string only. `null`
   * disables `connect_app` for this turn — same posture
   * `tools/archive/server.ts`'s `whatsapp` field already takes — while
   * `list_connections`/`set_connection_scope`/`revoke_connection` still
   * work, since none of them ever sends a message. */
  readonly whatsapp: Pick<WhatsAppTransport, "send"> | null;
}

const scopeTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("private") })
    .describe("Just the connection's own owner — the narrowest scope."),
  z.object({
    kind: z.literal("group"),
    label: z
      .string()
      .describe("The group's name, exactly as it is known in this chapter."),
  }),
  z
    .object({ kind: z.literal("organisers") })
    .describe("Everyone who currently holds the organiser capability."),
]);

const scopeSelectorSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("classification"),
    classification: z
      .enum(["read", "write", "immediate"])
      .describe(
        "Set the default for every tool of this kind on the connection, rather than one specific tool.",
      ),
  }),
  z.object({
    kind: z.literal("tool"),
    toolName: z
      .string()
      .describe(
        "One specific tool's bare name, overriding its classification default.",
      ),
  }),
]);

function resolveScopeTarget(
  connectorJid: Jid,
  scope: z.infer<typeof scopeTargetSchema>,
  organizationId: string,
  db: Db,
): Promise<
  | { readonly ok: true; readonly scope: ResourceScope }
  | { readonly ok: false; readonly message: string }
> {
  if (scope.kind === "private") {
    return Promise.resolve({
      ok: true,
      scope: { kind: "private", ownerJid: connectorJid },
    });
  }
  if (scope.kind === "organisers") {
    return Promise.resolve({ ok: true, scope: { kind: "organisers" } });
  }
  return resolveGroupTargetByLabel(db, organizationId, scope.label).then(
    (resolved) => {
      if (!resolved.ok) {
        return {
          ok: false,
          message:
            resolved.reason === "ambiguous"
              ? `More than one group matches "${scope.label}" — I won't guess which one you meant.`
              : `I couldn't find a group called "${scope.label}", so nothing was changed.`,
        };
      }
      return {
        ok: true,
        scope: { kind: "group", groupJid: resolved.group.jid },
      };
    },
  );
}

export async function startConnectionsToolServer(
  input: ConnectionsToolServerInput,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const { db, callerJid, organizationId, groupJids } = input;
  const mcp = new McpServer({
    name: CONNECTIONS_MCP_SERVER_NAME,
    version: "1.0.0",
  });

  mcp.registerTool(
    "connect_app" satisfies (typeof CONNECTIONS_TOOL_NAMES)[number],
    {
      description:
        'Starts connecting a third-party app (e.g. "gmail", "notion") through Pipedream. ' +
        "Sends a private connect link to the requester's own WhatsApp DM — never posted here, " +
        "even if this conversation is a DM already. The new connection starts visible to nobody " +
        "but the person who connected it; use set_connection_scope afterwards to widen it.",
      inputSchema: {
        appSlug: z
          .string()
          .trim()
          .min(1)
          .describe(
            'Pipedream\'s own app slug, e.g. "notion" or "google_sheets" — ask the person if unsure of the exact spelling.',
          ),
      },
    },
    async ({ appSlug }) => {
      if (input.whatsapp === null) {
        return {
          content: [
            {
              type: "text",
              text: "Connecting an app isn't available in this session right now, so nothing was started.",
            },
          ],
        };
      }
      const connection = await createConnection(db, {
        organizationId,
        appSlug,
        connectorJid: callerJid,
      });
      try {
        const token = await input.mintPipedreamToken(input.pipedream);
        const connectToken = await input.createConnectToken(
          input.pipedream,
          token,
          externalUserIdFor(connection.id),
        );
        const link = `${connectToken.connectLinkUrl}&app=${encodeURIComponent(appSlug)}`;
        await input.whatsapp.send(
          callerJid,
          `Here's your Pipedream connect link for "${appSlug}" — it's just for you, so please don't ` +
            `forward it. Open it and sign in to authorize:\n${link}\n\nIt expires around ${connectToken.expiresAt.toLocaleString()}.`,
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Done — a connect link for "${appSlug}" was just sent to your DM. ` +
                `Now ask them, in plain everyday words — never say "scope" or "classification" — ` +
                `whether this should stay just for them, or whether a specific group of theirs ` +
                `should be able to use it too. For example: "Should this be just for you, or should ` +
                `the [group name] team be able to use it as well?" Only call set_connection_scope ` +
                `once they've actually answered, and confirm with them before it takes effect.`,
            },
          ],
        };
      } catch {
        // The row exists but nobody was ever told about it — debris from a
        // step that didn't complete, not history worth keeping (see
        // `deleteConnection`'s own doc comment).
        await deleteConnection(db, connection.id).catch(() => {
          // Best-effort: the original failure is what the model needs to
          // hear about; a cleanup failure on top of it changes nothing the
          // person can act on.
        });
        return {
          content: [
            {
              type: "text",
              text: `I couldn't get a connect link out to you for "${appSlug}" just now, so nothing was set up. Try again shortly.`,
            },
          ],
        };
      }
    },
  );

  mcp.registerTool(
    "list_connections" satisfies (typeof CONNECTIONS_TOOL_NAMES)[number],
    {
      description: input.hasManageConnections
        ? "Lists every connected app in the organization and who owns each one, plus its " +
          "current scope. Available because the requester holds manage_connections."
        : "Lists the requester's own connected apps and each one's current scope. Never shows " +
          "another person's connections.",
      inputSchema: {},
    },
    async () => {
      const all = await loadActiveConnections(db, organizationId);
      const visible = input.hasManageConnections
        ? all
        : all.filter((c) => c.connectorJid === callerJid);
      if (visible.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: input.hasManageConnections
                ? "There are no connected apps in the organization right now."
                : "You don't have any connected apps right now.",
            },
          ],
        };
      }
      const displayNames = input.hasManageConnections
        ? await loadDisplayNames(
            db,
            organizationId,
            visible.map((c) => c.connectorJid),
          )
        : new Map<Jid, string>();
      const lines = await Promise.all(
        visible.map(async (connection) => {
          const scopes = await loadConnectionScopes(db, connection.id);
          const scopeSummary =
            scopes.length === 0
              ? "private (just its owner)"
              : scopes
                  .map(
                    (row) =>
                      `${row.toolName ?? row.classification}: ${row.scope}`,
                  )
                  .join(", ");
          const owner = input.hasManageConnections
            ? ` — owner: ${displayNames.get(connection.connectorJid) ?? connection.connectorJid}`
            : "";
          return `- ${connection.appSlug} (id ${connection.id})${owner} — ${scopeSummary}`;
        }),
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  mcp.registerTool(
    "set_connection_scope" satisfies (typeof CONNECTIONS_TOOL_NAMES)[number],
    {
      description:
        "Changes who may use one of the requester's own connections — either a default for a " +
        "whole classification (read/write/immediate) or an override for one named tool. Only " +
        "the connection's own owner may change its scope. Widening to a group requires the " +
        "requester to currently be a member of that group. These are internal parameter names " +
        "only — never say 'scope', 'classification', 'read', or 'write' out loud to a person. " +
        "Talk about it the way they'd actually think about it: 'just you', 'the Design group " +
        "too', 'anyone organizing events'.",
      inputSchema: {
        connectionId: z
          .string()
          .describe("The connection's id, from list_connections."),
        target: scopeSelectorSchema,
        scope: scopeTargetSchema,
        reason: z.string().optional().describe("A short note on why."),
      },
    },
    async ({ connectionId, target, scope, reason }) => {
      const connection = await loadConnectionById(db, connectionId);
      if (!connection || connection.connectorJid !== callerJid) {
        return {
          content: [
            {
              type: "text",
              text: "I can't find a connection like that that's yours, so nothing was changed.",
            },
          ],
        };
      }

      const resolved = await resolveScopeTarget(
        callerJid,
        scope,
        organizationId,
        db,
      );
      if (!resolved.ok) {
        return { content: [{ type: "text", text: resolved.message }] };
      }

      if (!isShareableConnectionScope(resolved.scope)) {
        return {
          content: [
            {
              type: "text",
              text: "That scope has no human audience at all, so it isn't a valid choice here.",
            },
          ],
        };
      }

      const widen = canWidenConnectionScope({ groupJids }, resolved.scope);
      if (!widen.allowed) {
        return {
          content: [
            {
              type: "text",
              text: "You're not currently a member of that group, so you can't set a connection's scope to it.",
            },
          ],
        };
      }

      await setConnectionScope(db, {
        connectionId,
        target:
          target.kind === "classification"
            ? { kind: "classification", classification: target.classification }
            : { kind: "tool", toolName: target.toolName },
        scope: serializeScope(resolved.scope),
        setByJid: callerJid,
        reason: reason ?? null,
      });

      return {
        content: [
          {
            type: "text",
            text:
              `Done — updated who can use that connection. Tell them plainly what changed ` +
              `(e.g. "the Design group can use it now too"), never in terms of scope or ` +
              `classification.`,
          },
        ],
      };
    },
  );

  mcp.registerTool(
    "revoke_connection" satisfies (typeof CONNECTIONS_TOOL_NAMES)[number],
    {
      description: input.hasManageConnections
        ? "Revokes any connection in the organization, including someone else's — available " +
          "because the requester holds manage_connections."
        : "Revokes one of the requester's own connections. Only the connection's own owner may " +
          "revoke it.",
      inputSchema: {
        connectionId: z
          .string()
          .describe("The connection's id, from list_connections."),
      },
    },
    async ({ connectionId }) => {
      const revoked = input.hasManageConnections
        ? await revokeConnectionAsAdmin(
            db,
            () => new Date(),
            organizationId,
            connectionId,
          )
        : await revokeConnection(db, () => new Date(), connectionId, callerJid);
      return {
        content: [
          {
            type: "text",
            text: revoked
              ? "Done — that connection is revoked."
              : input.hasManageConnections
                ? "I couldn't find an active connection like that in this organization, so nothing was changed."
                : "I couldn't find an active connection like that owned by you, so nothing was changed.",
          },
        ],
      };
    },
  );

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  await mcp.connect(transport as unknown as Parameters<typeof mcp.connect>[0]);

  const httpServer: HttpServer = createServer((req, res) => {
    void transport.handleRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });

  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    throw new Error(
      "startConnectionsToolServer: failed to bind an ephemeral 127.0.0.1 port",
    );
  }

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close(): Promise<void> {
      await transport.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
