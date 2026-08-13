/**
 * The one tool mounted inside an automation's own firing (`agent/
 * automation-turn.ts`) — never mounted in a real chat turn, and never the
 * general memory server's `share` tool. That split is the load-bearing
 * safety property of this whole feature: the model may write content
 * through `create_document`, but who gets to see it is decided entirely by
 * `db/schema.ts`'s `automations.share_targets` (fixed at creation, applied
 * by the runner after this server has already closed) — there is no tool
 * call available here through which the model could widen that itself.
 *
 * Classified `"immediate"` (`tool-classification.ts`) — ungated on purpose,
 * since there is nobody live to ask.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Db } from "../../db/index.js";
import { ANYA_CONTACT_JID } from "../../transport/repository.js";
import { insertMemory } from "../../memory/repository.js";
import type { Jid } from "../../transport/types.js";

export const AUTOMATION_OUTPUT_MCP_SERVER_NAME = "automation_output";

export const AUTOMATION_OUTPUT_TOOL_NAMES = ["create_document"] as const;

export interface AutomationOutputServerInput {
  readonly db: Db;
  readonly ownerJid: Jid;
  /** The single provenance row for this entire firing — every document this
   * firing creates traces back to the same trigger (`db/schema.ts`'s
   * `memories.sourceMessageId` doc comment: "no memory without the message
   * it came from"). Created once by the runner before this server starts. */
  readonly sourceMessageId: string;
  readonly clock: () => Date;
  /** Mutated as `create_document` is called — the runner reads this after
   * the session closes to know what to apply `share_targets` to. A plain
   * array closed over rather than a return value, since MCP tool results
   * only ever reach the model, never the caller that started this server. */
  readonly createdMemoryIds: string[];
}

export async function startAutomationOutputServer(
  input: AutomationOutputServerInput,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const mcp = new McpServer({
    name: AUTOMATION_OUTPUT_MCP_SERVER_NAME,
    version: "1.0.0",
  });

  mcp.registerTool(
    "create_document" satisfies (typeof AUTOMATION_OUTPUT_TOOL_NAMES)[number],
    {
      description:
        "Records a document/note this automation produced. Content only — who else can see it " +
        "is decided by the automation's own pre-approved sharing, not by you; do not describe " +
        "sharing decisions in the content itself.",
      inputSchema: {
        content: z.string().min(1).describe("The document's full content."),
        title: z.string().optional().describe("A short title, if useful."),
      },
    },
    async ({ content, title }) => {
      const body = title ? `${title}\n\n${content}` : content;
      const now = input.clock();
      const row = await insertMemory(input.db, {
        subjectJid: input.ownerJid,
        scope: "private",
        scopeGroupJid: null,
        kind: "fact",
        content: body,
        sourceMessageId: input.sourceMessageId,
        authoredByJid: ANYA_CONTACT_JID,
        observedAt: now,
      });
      input.createdMemoryIds.push(row.id);
      return {
        content: [{ type: "text", text: "Recorded." }],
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
      "startAutomationOutputServer: failed to bind an ephemeral 127.0.0.1 port",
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
