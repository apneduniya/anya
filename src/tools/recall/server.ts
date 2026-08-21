/**
 * The self-authored MCP server behind `recall` — one general-purpose
 * retrieval tool replacing three narrow ones (`whatdoyouknow`, `who_is`,
 * `search_chat_history`), added 2026-08-21 after a real incident showed the
 * cost of the narrow shape directly: asked to check the real group's chat
 * history, Anya could only ever see her own DM with the asker (a separate,
 * now-fixed bug — `transport/zaileys/index.ts`'s `@lid` resolution), and
 * separately, asked a structured question ("how many members"), no tool
 * existed that could answer it at all. Fixing the bug and adding one more
 * narrow tool per missing question is exactly the shape this file exists to
 * stop doing.
 *
 * Verified against how comparable systems actually solve this (not
 * guessed): OpenClaw exposes one general `memory_search` plus one
 * `sessions_search`, never narrow per-question tools. Hermes Agent's memory
 * providers stay in the single digits across every backend they support —
 * one provider (Holographic) is a *single* tool, `fact_store`, with
 * sub-operations as parameters rather than separate tools per operation.
 * ElizaOS's entire retrieval surface is three functions:
 * `getMemories`/`searchMemories`/`getMemory`. Anthropic's own published
 * tool-design guidance
 * (anthropic.com/engineering/writing-tools-for-agents) recommends exactly
 * this consolidation, with the concrete example of replacing
 * `get_customer_by_id` + `list_transactions` + `list_notes` with one
 * `get_customer_context` tool.
 *
 * The one thing none of those systems do — and the one thing this file
 * does NOT do either — is give the model raw, unrestricted access to the
 * underlying store. Every fan-out below calls an *already scope-checked*
 * function (`recallRelevantMemories`, `getRecordForSubject`,
 * `searchArchive`, a workspace read confined to the ambient scope) — this
 * tool is a consolidated *interface*, not a bypass of the enforcement each
 * of those functions already does. A generic raw-SQL tool over Anya's own
 * database was considered and rejected before (see
 * `agents/architecture/*.md`'s own note on why): unlike a Pipedream
 * connection, where the vendor enforces access control on its own side,
 * nothing else stands between a raw query and every scope-protected row
 * this codebase has (private DMs, private memories). Consolidating the
 * *interface* while keeping every *check* is the whole point of this file.
 *
 * Same construction shape as every other self-authored server here: an
 * in-process HTTP transport, started fresh per turn, with the asker's real
 * identity and the turn's room closed over at construction time rather than
 * accepted as tool input.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  getOwnRecord,
  getRecordForSubject,
  recallRelevantMemories,
  type RecallAsker,
} from "../../memory/repository.js";
import {
  getDirectoryProfileSummary,
  resolvePersonTargetByNameLoose,
} from "../../identity/roles-repository.js";
import { searchArchive, type ArchiveAsker } from "../../archive/repository.js";
import type { ArchiveSearchResult } from "../../archive/types.js";
import { canAccessWorkspace } from "../../workspace/access.js";
import { ambientWorkspaceScope } from "../../workspace/scope.js";
import { openWorkspaceStore } from "../../workspace/store.js";
import { RESERVED_DIR_NAME } from "../browser/profile.js";
import type { Db } from "../../db/index.js";
import type { Embedder } from "../../embeddings/types.js";
import type { Logger } from "../../lib/logger.js";
import type { Asker, TurnScope } from "../../scope/types.js";
import type { Jid } from "../../transport/types.js";

export const RECALL_MCP_SERVER_NAME = "recall";
export const RECALL_TOOL_NAMES = ["recall"] as const;

export interface RecallToolServerHandle {
  readonly url: string;
  close(): Promise<void>;
}

export interface RecallToolServerInput {
  readonly db: Db;
  readonly callerJid: Jid;
  readonly asker: Asker;
  readonly organizationId: string | null;
  readonly turn: TurnScope;
  readonly hasRapportCapability: boolean;
  /** Gates the chat-history half of the fan-out only — mirrors
   * `ask_chat_history`'s existing server-omission gate on
   * `search_chat_history`, preserved here rather than dropped just because
   * the two tools merged. The memory and workspace halves stay universal,
   * same as `whatdoyouknow`'s own "self-inspection is a right" posture. */
  readonly hasChatHistoryCapability: boolean;
  readonly workspaceBaseDir: string;
  readonly workspaceQuotaBytes: number;
  /** `null` degrades memory recall to full-text + trigram only — same
   * absent-means-degraded posture `agent/context.ts` already has for this
   * same embedder. */
  readonly embedder: Embedder | null;
  readonly log: Logger;
}

const MAX_WORKSPACE_HITS = 5;
const MAX_WORKSPACE_FILE_BYTES = 50_000; // skip anything large enough that a full read is wasteful for a keyword scan

/**
 * A deliberately simple, non-recursive keyword scan over the ambient
 * workspace's top-level text files — not semantic search, not a directory
 * walk. This is a v1 scope decision, not an oversight: chapter-scale
 * workspace usage (`create_document`'s own output, a handful of saved
 * notes) is realistically flat, and a plain substring match on real file
 * content is exactly the "keyword" half of the hybrid retrieval every
 * researched system also uses underneath its semantic half. Revisit if a
 * real subdirectory-heavy workspace ever needs this to walk deeper.
 */
async function searchWorkspaceContent(
  db: Db,
  asker: Asker,
  turn: TurnScope,
  query: string,
  workspaceBaseDir: string,
  workspaceQuotaBytes: number,
  log: Logger,
): Promise<readonly { readonly fileName: string; readonly snippet: string }[]> {
  const scope = ambientWorkspaceScope(turn);
  const allowed = await canAccessWorkspace(db, asker, turn, scope);
  if (!allowed) return [];

  const store = openWorkspaceStore(workspaceBaseDir, workspaceQuotaBytes, scope);
  const entries = await store.list(".").catch((err: unknown) => {
    log.debug({ err }, "recall: workspace listing failed during fan-out, skipping");
    return [] as readonly string[];
  });

  const needle = query.toLowerCase();
  const hits: { fileName: string; snippet: string }[] = [];
  for (const name of entries) {
    if (hits.length >= MAX_WORKSPACE_HITS) break;
    if (name === RESERVED_DIR_NAME) continue;
    const data = await store.get(name);
    if (!data || data.length > MAX_WORKSPACE_FILE_BYTES) continue;
    const text = data.toString("utf8");
    // A binary file decoded as UTF-8 for a keyword scan reads back mostly as
    // replacement characters — same heuristic `tools/workspace/server.ts`'s
    // own `decodeTextOrNull` already uses, kept independent here rather
    // than imported since that function isn't exported and this is a
    // one-line check, not worth a new export for.
    const replacementCount = (text.match(/�/g) ?? []).length;
    if (text.length > 0 && replacementCount / text.length > 0.05) continue;
    const idx = text.toLowerCase().indexOf(needle);
    if (idx === -1) continue;
    const start = Math.max(0, idx - 80);
    const end = Math.min(text.length, idx + needle.length + 80);
    hits.push({
      fileName: name,
      snippet: `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${
        end < text.length ? "…" : ""
      }`,
    });
  }
  return hits;
}

function formatOwnRecord(record: Awaited<ReturnType<typeof getOwnRecord>>, callerJid: Jid): string {
  const { rows, hiddenHereCount } = record;
  const notice =
    hiddenHereCount === 0
      ? ""
      : `IMPORTANT — ${hiddenHereCount} further ${
          hiddenHereCount === 1 ? "record" : "records"
        } about you exist and may NOT be read out in this chat. You must say that ${
          hiddenHereCount === 1 ? "one more record exists" : `${hiddenHereCount} more records exist`
        }, and offer to go through everything in a direct message. Do not claim this list is complete.\n\n`;

  if (rows.length === 0) {
    return hiddenHereCount === 0
      ? "Nothing is currently remembered about you."
      : `${notice}Nothing about this person can be read out in this chat.`;
  }

  const idInstruction =
    "IMPORTANT — each line below starts with a reference id in brackets, for YOUR OWN later " +
    "tool calls only (forget/share/who_can_see). Never read it aloud or print it — refer to a " +
    "fact by its content instead.\n\n";

  return (
    notice +
    idInstruction +
    rows
      .map((r) => {
        const authorship = r.authoredByJid === callerJid ? "" : ", said by someone else";
        return `- [${r.id}] (${r.kind}, ${r.scope}${authorship}) ${r.content} — recorded ${r.observedAt.toISOString().slice(0, 10)}`;
      })
      .join("\n")
  );
}

function formatSubjectRecord(
  profile: Awaited<ReturnType<typeof getDirectoryProfileSummary>>,
  record: Awaited<ReturnType<typeof getRecordForSubject>>,
): string | null {
  if (!profile && record.rows.length === 0 && record.roomBlockedCount === 0) {
    return null;
  }
  const header = profile
    ? `${profile.displayName}${profile.domainName ? ` — ${profile.domainName}` : ""}${
        profile.bio ? `. ${profile.bio}` : ""
      }`
    : "No directory entry for this person, but there are remembered facts about them:";

  const blockedNotice =
    record.roomBlockedCount === 0
      ? ""
      : `\n\nIMPORTANT — ${record.roomBlockedCount} further ${
          record.roomBlockedCount === 1 ? "fact" : "facts"
        } about this person exist but may NOT be read out in this room. Say that ${
          record.roomBlockedCount === 1
            ? "one more exists"
            : `${record.roomBlockedCount} more exist`
        } and offer to continue in a direct message. Do not claim this is everything.`;

  if (record.rows.length === 0) {
    return `${header}\n\nNo other remembered facts about them, here.${blockedNotice}`;
  }
  const facts = record.rows.map((r) => `- (${r.kind}) ${r.content}`).join("\n");
  return `${header}\n\n${facts}${blockedNotice}`;
}

function formatMemoryHits(
  rows: Awaited<ReturnType<typeof recallRelevantMemories>>["rows"],
): string | null {
  if (rows.length === 0) return null;
  return rows.map((r) => `- (${r.kind}, ${r.matchStrength ?? "match"}) ${r.content}`).join("\n");
}

function formatArchiveHits(results: readonly ArchiveSearchResult[]): string | null {
  if (results.length === 0) return null;
  return results
    .map((r) => {
      const who = r.senderName ?? "someone";
      const where = r.isGroup ? "in a group" : "in a DM";
      const when = r.sentAt.toISOString().slice(0, 10);
      const bodyLine = r.body.length > 0 ? r.body : "(no text — media only)";
      const attachmentLine = r.attachment
        ? r.attachment.status === "stored"
          ? `\n  attachment: ${r.attachment.fileName ?? "(unnamed)"} (${r.attachment.mimeType}) — [message:${r.messageId}]`
          : `\n  attachment: ${r.attachment.fileName ?? "(unnamed)"} — no longer available`
        : "";
      return `- [${when}] ${who} ${where}: ${bodyLine}${attachmentLine}`;
    })
    .join("\n");
}

function formatWorkspaceHits(
  hits: readonly { readonly fileName: string; readonly snippet: string }[],
): string | null {
  if (hits.length === 0) return null;
  return hits.map((h) => `- ${h.fileName}: "${h.snippet}"`).join("\n");
}

export async function startRecallToolServer(
  input: RecallToolServerInput,
): Promise<RecallToolServerHandle> {
  const {
    db,
    callerJid,
    asker,
    organizationId,
    turn,
    hasRapportCapability,
    hasChatHistoryCapability,
    workspaceBaseDir,
    workspaceQuotaBytes,
    embedder,
    log,
  } = input;

  const mcp = new McpServer({ name: RECALL_MCP_SERVER_NAME, version: "1.0.0" });

  mcp.registerTool(
    "recall" satisfies (typeof RECALL_TOOL_NAMES)[number],
    {
      description:
        "Searches everything Anya actually has stored — memories, chat history she's recorded, " +
        "and files in this conversation's workspace — in one call, and reports plainly when " +
        "nothing real turned up rather than guessing. Use `about` to focus on a specific person " +
        "(their directory profile plus everything remembered about them); use `query` for a topic, " +
        "keyword, or question. Give at least one.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            'A topic, keyword, or question to search for, e.g. "venue" or "who mentioned the poster". ' +
              "Omit only if you're using `about` and want everything on file about that person, full stop.",
          ),
        about: z
          .string()
          .optional()
          .describe(
            "A specific person's name (a first name or partial name is fine) to focus the search " +
              "on them — their profile plus every memory about them. " +
              'Pass "me" (or "yourself") for ' +
              "the person you're talking to's own record instead of a name. Omit to search " +
              "generally instead.",
          ),
      },
    },
    async ({ query, about }) => {
      if (!query && !about) {
        return {
          content: [
            {
              type: "text",
              text: "Give recall a query, a person's name (`about`), or both — it needs at least one to search for.",
            },
          ],
        };
      }

      const sections: string[] = [];

      if (about) {
        // A name is what this parameter is documented to take — but "what do
        // you know about me" has no natural name to give, so a small,
        // deterministic set of self-referents is checked first, never fuzzy-
        // matched against the directory (which could otherwise resolve
        // "myself" to an unrelated real person coincidentally named that).
        const isSelfReferent = ["me", "myself", "you", "yourself"].includes(
          about.trim().toLowerCase(),
        );
        let targetJid: Jid | null = isSelfReferent ? callerJid : null;
        let notFoundMessage: string | null = null;
        if (!isSelfReferent) {
          if (organizationId === null) {
            notFoundMessage = `No directory is configured here, so "${about}" can't be looked up.`;
          } else {
            const resolved = await resolvePersonTargetByNameLoose(db, organizationId, about, log);
            if (resolved.ok) targetJid = resolved.contactJid;
            else if (resolved.reason === "ambiguous") {
              notFoundMessage = resolved.candidateNames?.length
                ? `More than one person matches "${about}" — recall won't guess which one you meant:\n${resolved.candidateNames.map((n) => `- ${n}`).join("\n")}`
                : `More than one person named "${about}" — recall won't guess which one you meant.`;
            } else {
              notFoundMessage = `No one named "${about}" found in the directory.`;
            }
          }
        }

        if (notFoundMessage) {
          sections.push(notFoundMessage);
        } else if (targetJid === callerJid) {
          // Own-record path even when the caller typed their own real name
          // rather than a self-referent — the fuller view (with ids, for
          // their own later forget/share/who_can_see calls) is strictly
          // more useful to them than the third-party view, which never
          // shows ids at all.
          const own = await getOwnRecord(db, asker.jid, turn);
          sections.push(`About you:\n${formatOwnRecord(own, callerJid)}`);
        } else if (targetJid && organizationId !== null) {
          const [profile, record] = await Promise.all([
            getDirectoryProfileSummary(db, organizationId, targetJid),
            getRecordForSubject(
              db,
              {
                askerJid: asker.jid,
                isOrganiser: asker.isOrganiser,
                hasRapportCapability,
                groupJids: asker.groupJids,
                roleTierIds: asker.roleTierIds,
              } satisfies RecallAsker,
              turn,
              targetJid,
            ),
          ]);
          const formatted = formatSubjectRecord(profile, record);
          sections.push(
            `About ${about}:\n${formatted ?? "Nothing on file about them — no directory entry, and no remembered facts."}`,
          );
        }
      }

      if (query) {
        const embedding = embedder ? await embedder.embed(query) : null;
        const memories = await recallRelevantMemories(
          db,
          {
            askerJid: asker.jid,
            isOrganiser: asker.isOrganiser,
            hasRapportCapability,
            groupJids: asker.groupJids,
            roleTierIds: asker.roleTierIds,
          } satisfies RecallAsker,
          turn,
          query,
          embedding,
        );
        const memoryText = formatMemoryHits(memories.rows);
        if (memoryText) sections.push(`From memory:\n${memoryText}`);

        if (hasChatHistoryCapability) {
          const archiveResults = await searchArchive(
            db,
            {
              askerJid: asker.jid,
              groupJids: asker.groupJids,
              roleTierIds: asker.roleTierIds,
            } satisfies ArchiveAsker,
            turn,
            query,
          );
          const archiveText = formatArchiveHits(archiveResults);
          if (archiveText) sections.push(`From chat history:\n${archiveText}`);
        }

        const workspaceHits = await searchWorkspaceContent(
          db,
          asker,
          turn,
          query,
          workspaceBaseDir,
          workspaceQuotaBytes,
          log,
        );
        const workspaceText = formatWorkspaceHits(workspaceHits);
        if (workspaceText) sections.push(`From files in this workspace:\n${workspaceText}`);
      }

      log.debug(
        { senderJid: callerJid, sectionCount: sections.length },
        "recall: search_history executed",
      );

      if (sections.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "Nothing matching that was found — not in memory, chat history, or this workspace's files.",
            },
          ],
        };
      }
      return { content: [{ type: "text", text: sections.join("\n\n") }] };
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
    throw new Error("startRecallToolServer: failed to bind an ephemeral 127.0.0.1 port");
  }

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close(): Promise<void> {
      await transport.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
