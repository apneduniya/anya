/**
 * The self-authored MCP server behind `whatdoyouknow`/`forget` — natural-
 * language-invokable (the model calls these as tools; there is no slash
 * command to type), but self-service only, absolutely: neither tool ever
 * accepts a caller identity as input. `callerJid` is closed over here, at
 * construction time, from the actual sender of the actual turn — the model
 * cannot argue its way into acting on a different person's record no
 * matter what the conversation says, because there is no parameter through
 * which it could even try.
 *
 * Started fresh per turn by `turn.ts` (matching ADR 0011 §1's one-fresh-
 * session posture) — never a long-lived shared server, and deliberately
 * not a spawned subprocess: rocky-proxy's `McpServerConfig` only speaks
 * stdio/sse/http (verified against `vendor/rocky-proxy/core/src/options.ts`),
 * and this app builds to one bundled `dist/index.js` (tsup, single entry,
 * `tsup.config.ts`) — a subprocess would need its own build target and its
 * own `DATABASE_URL` handed across a process boundary for no real benefit.
 * An HTTP transport bound to `127.0.0.1` on an OS-assigned ephemeral port
 * reuses the connection the main process already has open instead.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Db } from "../../db/index.js";
import { forgetMemory, getOwnRecord } from "../../memory/repository.js";
import type { Jid } from "../../transport/types.js";

export const MEMORY_MCP_SERVER_NAME = "memory";

/** The exact two tool names registered below — the one source of truth
 * `agent/capabilities.ts` qualifies for `allowedTools` and
 * `tool-classification.ts` classifies, so renaming a tool here can't drift
 * out of sync with either. */
export const MEMORY_TOOL_NAMES = ["whatdoyouknow", "forget"] as const;

export interface MemoryToolServerHandle {
  readonly url: string;
  close(): Promise<void>;
}

function formatOwnRecord(
  rows: Awaited<ReturnType<typeof getOwnRecord>>,
): string {
  if (rows.length === 0) {
    return "Nothing is currently remembered about you.";
  }
  return rows
    .map(
      (r) =>
        `- [${r.id}] (${r.kind}, ${r.scope}) ${r.content} — recorded ${r.observedAt.toISOString().slice(0, 10)}`,
    )
    .join("\n");
}

export async function startMemoryToolServer(
  db: Db,
  callerJid: Jid,
): Promise<MemoryToolServerHandle> {
  const mcp = new McpServer({ name: MEMORY_MCP_SERVER_NAME, version: "1.0.0" });

  mcp.registerTool(
    "whatdoyouknow" satisfies (typeof MEMORY_TOOL_NAMES)[number],
    {
      description:
        "Lists everything currently remembered about the person you're talking to, with sources. " +
        "Takes no input — this always shows the asker's own record; it has no way to look up " +
        "anyone else's.",
    },
    async () => {
      const rows = await getOwnRecord(db, callerJid);
      return { content: [{ type: "text", text: formatOwnRecord(rows) }] };
    },
  );

  mcp.registerTool(
    "forget" satisfies (typeof MEMORY_TOOL_NAMES)[number],
    {
      description:
        "Tombstones one specific remembered fact by its id, permanently, for the person you're " +
        "talking to. Only ever affects the asker's own record — never anyone else's, no matter " +
        "what id is given. Look up the id via whatdoyouknow first; never guess one.",
      inputSchema: {
        memoryId: z
          .string()
          .describe("The exact memory id, as shown by whatdoyouknow."),
        reason: z
          .string()
          .describe(
            "A short note on why this is being forgotten, kept for the audit trail.",
          ),
      },
    },
    async ({ memoryId, reason }) => {
      const result = await forgetMemory(
        db,
        callerJid,
        memoryId,
        reason,
        new Date(),
      );
      const text =
        result === "forgotten"
          ? "Done — that's been forgotten."
          : "I couldn't find that as one of your own remembered facts, so nothing was changed.";
      return { content: [{ type: "text", text }] };
    },
  );

  // Stateful mode, deliberately, not the SDK's "stateless" mode — this
  // transport is meant to persist for exactly one turn's session (many
  // requests: initialize, tools/list, one or more tools/call), not be
  // thrown away after a single request. Confirmed by hitting this the hard
  // way: "stateless" mode in this SDK version requires a genuinely *fresh*
  // `StreamableHTTPServerTransport` per HTTP request (its own source
  // comment: "In stateless mode ... each request must use a fresh
  // transport") — reusing one instance across requests under that mode
  // returned a bare 500 with no body on the second request. A real
  // `sessionIdGenerator` is what "one session, many requests" actually
  // means to this SDK.
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  // The SDK's own `Transport` interface declares `onclose?: () => void`
  // (an optional property whose *value*, if present, must be exactly
  // `() => void`), but `StreamableHTTPServerTransport`'s concrete getter is
  // typed `(() => void) | undefined` — a real property of that class is
  // simply wider than the interface's `exactOptionalPropertyTypes`-strict
  // shape allows, unrelated to anything this file does. `mcp.connect`
  // wants a `Transport`, and this class already implements one at runtime.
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
      "startMemoryToolServer: failed to bind an ephemeral 127.0.0.1 port",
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
