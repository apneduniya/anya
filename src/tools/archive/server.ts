/**
 * The self-authored MCP server behind `send_attachment` — same shape and
 * same reasoning as `tools/memory/server.ts`: an in-process HTTP transport,
 * started fresh per turn, closed over the asker's identity at construction
 * time rather than accepting it as a tool input. Here that matters for a
 * different reason than memory's self-service guarantee: a DM's visibility
 * (`archive/repository.ts`) depends on the real asker's JID, and there is
 * no parameter through which the model could substitute a different one
 * and read someone else's private conversation.
 *
 * `search_chat_history` — this server's own search tool until 2026-08-21 —
 * moved to `tools/recall/server.ts`'s consolidated `recall` tool, alongside
 * `whatdoyouknow`/`who_is`. See that file's own header for why. What
 * survives here is the one action tool a *result* of a search leads to
 * (sending a found attachment back), which is a different question from
 * finding it in the first place — kept as its own server for that reason,
 * still calling `archive/repository.ts`'s `getVisibleAttachmentForMessage`
 * to independently re-check visibility rather than trusting whatever
 * `recall` already showed.
 */
import { createServer, type Server as HttpServer } from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { getVisibleAttachmentForMessage, type ArchiveAsker } from "../../archive/repository.js";
import type { TurnScope } from "../../scope/index.js";
import type { AttachmentStore } from "../../attachments/types.js";
import type { Db } from "../../db/index.js";
import type { Logger } from "../../lib/logger.js";
import type { Jid, WhatsAppTransport } from "../../transport/types.js";

export const ARCHIVE_MCP_SERVER_NAME = "archive";
export const ARCHIVE_TOOL_NAMES = ["send_attachment"] as const;

export interface ArchiveToolServerHandle {
  readonly url: string;
  close(): Promise<void>;
}

export interface ArchiveToolServerDeps {
  readonly db: Db;
  readonly asker: ArchiveAsker;
  /** Where this turn is running. Closed over for exactly the same reason as
   * `asker`: the room half of visibility must not be something a tool call
   * can name, or a model could ask "as if" it were in another group. */
  readonly turn: TurnScope;
  /** Where `send_attachment` actually posts — the chat this turn is
   * happening in, which may be a different chat than the one the
   * attachment was originally captured in (e.g. found via a DM search,
   * asked to be sent into the group). */
  readonly currentChatId: Jid;
  /** Narrowed to exactly what this server uses, same "least privilege"
   * posture as `agent/handle-message.ts`'s own `Pick<WhatsAppTransport, ...>`
   * field. `null` disables `send_attachment` entirely (see that tool's
   * handler) rather than this server failing to construct. */
  readonly whatsapp: Pick<WhatsAppTransport, "sendAttachment" | "capabilities"> | null;
  /** `null` when R2 isn't configured — same posture as everywhere else this
   * codebase already treats "not configured" as "feature absent," not an
   * error. */
  readonly attachmentStore: AttachmentStore | null;
  readonly log: Logger;
}

export async function startArchiveToolServer(
  deps: ArchiveToolServerDeps,
): Promise<ArchiveToolServerHandle> {
  const { db, asker, turn, currentChatId, whatsapp, attachmentStore, log } = deps;
  const mcp = new McpServer({
    name: ARCHIVE_MCP_SERVER_NAME,
    version: "1.0.0",
  });

  mcp.registerTool(
    "send_attachment" satisfies (typeof ARCHIVE_TOOL_NAMES)[number],
    {
      description:
        "Sends a previously-shared attachment back into THIS conversation — e.g. after " +
        "recall found a poster or document someone shared before. Takes the exact message id " +
        'shown by recall (the "[message:...]" reference next to an attachment line) — never guess ' +
        "one. Re-checks that the asker is actually entitled to see that message before sending " +
        "anything, independently of the earlier search.",
      inputSchema: {
        messageId: z
          .string()
          .min(1)
          .describe("The exact id from a recall result's [message:...] reference."),
      },
    },
    async ({ messageId }) => {
      if (whatsapp === null || !whatsapp.capabilities.attachments) {
        log.debug(
          { messageId },
          "archive: send_attachment unavailable — attachments capability disabled",
        );
        return {
          content: [
            {
              type: "text",
              text: "Sending attachments isn't available right now.",
            },
          ],
        };
      }
      if (attachmentStore === null) {
        log.debug(
          { messageId },
          "archive: send_attachment unavailable — attachment store not configured",
        );
        return {
          content: [
            {
              type: "text",
              text: "Attachment storage isn't configured, so nothing can be sent.",
            },
          ],
        };
      }
      // Re-checked here independently of whatever search already showed —
      // `messageId` is just an opaque string once it leaves that tool's
      // output, and nothing enforces that the model only ever names one it
      // actually saw. See `getVisibleAttachmentForMessage`'s own doc
      // comment for why this can't be skipped as "already proven by
      // search."
      const attachment = await getVisibleAttachmentForMessage(db, asker, turn, messageId);
      if (attachment === null) {
        log.debug(
          { messageId },
          "archive: send_attachment refused — message not found or not visible to this asker",
        );
        return {
          content: [
            {
              type: "text",
              text: "I can't retrieve that — either it doesn't exist, it's no longer available, or it's not something you're able to see.",
            },
          ],
        };
      }
      const stored = await attachmentStore.get(attachment.r2Key);
      if (stored === null) {
        log.warn(
          { messageId },
          "archive: send_attachment failed — attachment no longer available in storage",
        );
        return {
          content: [{ type: "text", text: "That attachment is no longer available." }],
        };
      }
      await whatsapp.sendAttachment(
        currentChatId,
        attachment.kind,
        stored.body,
        attachment.mimeType,
        attachment.fileName ? { fileName: attachment.fileName } : undefined,
      );
      log.info({ messageId, mimeType: attachment.mimeType }, "archive: attachment sent");
      return { content: [{ type: "text", text: "Sent." }] };
    },
  );

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  // Same upstream `exactOptionalPropertyTypes` mismatch as
  // `tools/memory/server.ts` — see that file's comment on `mcp.connect`.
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
    throw new Error("startArchiveToolServer: failed to bind an ephemeral 127.0.0.1 port");
  }

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close(): Promise<void> {
      await transport.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
