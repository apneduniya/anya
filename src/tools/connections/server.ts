/**
 * The self-authored MCP server behind Anya's own management of Pipedream
 * connections (plan 0003 §3) — `connect_app` (start a new connection),
 * `list_connections`, `set_connection_scope`, and `revoke_connection`.
 *
 * Self-service, absolutely: every tool checks `connectorJid === callerJid`
 * and refuses otherwise. There is deliberately no admin override — not for
 * an org lead, not for whoever set the connection up on someone's behalf.
 * Operator decision, 2026-08-14: "everyone handles their own connections, no
 * one can revoke it except them (not even org or creator)." An earlier
 * `manage_connections` capability briefly existed and was removed the same
 * day, before it shipped to any real deployment — a misread of the original
 * ask, corrected once the intended meaning was stated plainly.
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
import { resolveGroupTargetByLabel } from "../../identity/roles-repository.js";
import type { Logger } from "../../lib/logger.js";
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
  setConnectionScope,
} from "../pipedream/repository.js";
import { canWidenConnectionScope, isShareableConnectionScope } from "../pipedream/scope.js";
import type { SyncResult } from "../pipedream/sync.js";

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
  readonly log: Logger;
  /** Injected, not imported from `pipedream/sync.js` directly — this file's
   * own header comment establishes that pattern precisely so a real network
   * call (a token mint plus a live `tools/list`) never runs inside a test
   * that only wants to prove this server's routing/authorization logic.
   * `agent/turn.ts` is the one real caller and passes the actual
   * `refreshAppToolCache` (curried over its own injected `Clock`). */
  readonly refreshAppToolCache: (
    db: Db,
    config: PipedreamConfig,
    appSlug: string,
    log: Logger,
  ) => Promise<SyncResult>;
}

const scopeTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("private") })
    .describe("Just the connection's own owner — the narrowest scope."),
  z.object({
    kind: z.literal("group"),
    label: z.string().describe("The group's name, exactly as it is known in this chapter."),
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
      .describe("One specific tool's bare name, overriding its classification default."),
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
  return resolveGroupTargetByLabel(db, organizationId, scope.label).then((resolved) => {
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
  });
}

export async function startConnectionsToolServer(
  input: ConnectionsToolServerInput,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const { db, callerJid, organizationId, groupJids, log } = input;
  const mcp = new McpServer({
    name: CONNECTIONS_MCP_SERVER_NAME,
    version: "1.0.0",
  });

  mcp.registerTool(
    "connect_app" satisfies (typeof CONNECTIONS_TOOL_NAMES)[number],
    {
      description:
        'Starts connecting a third-party app (e.g. "gmail", "notion") through Pipedream. ' +
        "Always sends the link through this tool's own delivery, never inline in your own reply " +
        "text — the link is capability-bearing and must never appear in anything you compose " +
        "yourself, even if this conversation is already the requester's own DM and the link would " +
        "technically land in this same chat either way. Phrase your own confirmation to match " +
        "reality, not a fixed script — and don't guess this from how the conversation feels: the " +
        "chat-context note earlier in your prompt always states plainly whether you're in a " +
        "private DM or a named group. If it says a private DM, say the link is coming right here " +
        '(never "to your DM", which reads as somewhere else when it isn\'t). If it names a group, ' +
        "describe it as going to their own DM instead — there, it genuinely is a different " +
        "destination. The new connection starts visible to nobody but the person who connected " +
        "it; use set_connection_scope afterwards to widen it.",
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
      // Best-effort, fire-and-forget, never awaited or allowed to roll back
      // the connection: real production incident, 2026-08-22 — two Gmail
      // connections existed for over a day with every one of their tools
      // permanently unmounted, because `pipedream_tool_cache` had no row for
      // `gmail` and nothing had ever called `refreshAppToolCache` for it (no
      // script, no scheduled job, nothing run on connect). This closes the
      // gap at its source instead of relying on an operator remembering to
      // run `pnpm sync:pipedream-tools` after the fact. A failure here changes
      // nothing about the connect flow that already succeeded — it just
      // leaves this app's tools in the same unmounted state they'd have been
      // in before this existed, not a new failure mode.
      //
      // Disclosed, harmless, found in review: if the connect flow itself
      // fails after this fires and rolls back via `deleteConnection` below,
      // this refresh can still complete afterward and write a real
      // `pipedream_tool_cache` row for that app slug — a cache entry for an
      // app with no active connection referencing it anymore. Genuinely
      // inert: `resolveSessionTools` only ever reads this cache for an app
      // that has an active connection (`loadActiveConnections`), so an
      // orphaned row is never read by anything. Not reconciled on purpose —
      // there's no behavior to fix, only unused data to eventually not have.
      //
      // One retry after a short delay (found in review: the original version
      // was a single unretried attempt, and this exact call is the thing a
      // transient Pipedream 5xx/rate-limit would silently defeat, reproducing
      // the incident this exists to fix). Still no rollback and no further
      // retry on a second failure — `pnpm sync:pipedream-tools` remains the
      // real backstop for whatever this can't self-heal.
      //
      // Two disclosed, accepted inefficiencies, found in review, neither
      // fixed here: this mints its own Pipedream token independently of the
      // one `input.mintPipedreamToken` mints moments later for
      // `createConnectToken` (two, sometimes three with the retry,
      // concurrent client-credentials mints where one could in principle be
      // shared); and this fires unconditionally even for a misspelled
      // `appSlug` never validated against Pipedream's real catalog, wasting
      // a mint+list round trip on a connection that will never work anyway.
      // Both are pure cost/latency, never correctness, and both are now
      // lower-stakes than when first found: `tools/pipedream/account-
      // source.ts`'s own self-heal (added the same review round) means the
      // real per-turn read path no longer depends on this call succeeding
      // at all.
      void input
        .refreshAppToolCache(db, input.pipedream, appSlug, log)
        .catch(async (firstErr: unknown) => {
          log.warn(
            { err: firstErr, appSlug, connectionId: connection.id },
            "connections: connect_app's tool-cache refresh failed once — retrying after a short delay",
          );
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return input.refreshAppToolCache(db, input.pipedream, appSlug, log);
        })
        .catch((err: unknown) => {
          log.error(
            { err, appSlug, connectionId: connection.id },
            "connections: connect_app's tool-cache refresh failed twice — giving up; " +
              "run `pnpm sync:pipedream-tools` to retry by hand",
          );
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
          `Here's your connect link for "${appSlug}" — it's just for you, so please don't ` +
            `forward it. Open it and sign in to authorize:\n${link}\n\nIt expires around ${connectToken.expiresAt.toLocaleString()}.`,
        );
        log.info(
          { senderJid: callerJid, connectionId: connection.id, appSlug },
          "connections: connect_app created a connection and sent its connect link",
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
      } catch (err: unknown) {
        log.error(
          { err, senderJid: callerJid, connectionId: connection.id, appSlug },
          "connections: connect_app failed to mint a connect link — rolling back the connection row",
        );
        // The row exists but nobody was ever told about it — debris from a
        // step that didn't complete, not history worth keeping (see
        // `deleteConnection`'s own doc comment).
        await deleteConnection(db, connection.id).catch((cleanupErr: unknown) => {
          // Best-effort: the original failure is what the model needs to
          // hear about; a cleanup failure on top of it changes nothing the
          // person can act on, but it's still worth a log line so the
          // orphaned row doesn't go unexplained.
          log.error(
            { err: cleanupErr, connectionId: connection.id },
            "connections: connect_app's rollback delete also failed — a connection row may be orphaned",
          );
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
      description:
        "Lists the requester's own connected apps and each one's current scope. Never shows " +
        "another person's connections.",
      inputSchema: {},
    },
    async () => {
      const all = await loadActiveConnections(db, organizationId);
      const visible = all.filter((c) => c.connectorJid === callerJid);
      if (visible.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "You don't have any connected apps right now.",
            },
          ],
        };
      }
      const lines = await Promise.all(
        visible.map(async (connection) => {
          const scopes = await loadConnectionScopes(db, connection.id);
          const scopeSummary =
            scopes.length === 0
              ? "private (just its owner)"
              : scopes
                  .map((row) => `${row.toolName ?? row.classification}: ${row.scope}`)
                  .join(", ");
          return `- ${connection.appSlug} (id ${connection.id}) — ${scopeSummary}`;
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
        connectionId: z.string().describe("The connection's id, from list_connections."),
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

      const resolved = await resolveScopeTarget(callerJid, scope, organizationId, db);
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
        log.warn(
          {
            senderJid: callerJid,
            connectionId,
            scopeKind: resolved.scope.kind,
          },
          "connections: set_connection_scope refused to widen into a group the caller isn't a member of",
        );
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

      log.info(
        {
          senderJid: callerJid,
          connectionId,
          targetKind: target.kind,
          scopeKind: resolved.scope.kind,
        },
        "connections: set_connection_scope applied",
      );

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
      description:
        "Revokes one of the requester's own connections. Only the connection's own owner may " +
        "revoke it — nobody else, including an org lead or whoever set it up on someone's " +
        "behalf, can revoke it for them.",
      inputSchema: {
        connectionId: z.string().describe("The connection's id, from list_connections."),
      },
    },
    async ({ connectionId }) => {
      const revoked = await revokeConnection(db, () => new Date(), connectionId, callerJid);
      log.info(
        { senderJid: callerJid, connectionId, revoked },
        "connections: revoke_connection processed",
      );
      return {
        content: [
          {
            type: "text",
            text: revoked
              ? "Done — that connection is revoked."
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
    void transport.handleRequest(req, res).catch((err: unknown) => {
      log.error({ err, senderJid: callerJid }, "connections: MCP request handling failed");
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });

  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    throw new Error("startConnectionsToolServer: failed to bind an ephemeral 127.0.0.1 port");
  }

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close(): Promise<void> {
      await transport.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
