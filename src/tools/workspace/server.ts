/**
 * The self-authored MCP server behind the filesystem workspace primitive
 * (plan 0005 Phase 2) — `list_files`, `read_file`, `write_file`,
 * `delete_file`. Same shape as every other self-authored server here: an
 * in-process HTTP transport, started fresh per turn, with the asker's
 * identity and the turn's room closed over at construction time rather than
 * accepted as tool input — see `tools/memory/server.ts`'s header for why
 * that isn't optional.
 *
 * Every tool defaults to the turn's own *ambient* workspace
 * (`workspace/scope.ts`'s `ambientWorkspaceScope` — a DM's own private
 * workspace, or the current group's shared one) and accepts an optional
 * `scope` argument to reach a workspace shared into a different scope
 * instead, mirroring `tools/connections/server.ts`'s `scopeTargetSchema`
 * vocabulary exactly (private/group-by-label/organisers — never `internal`,
 * which has no human audience and is not a valid tool target). Every call,
 * ambient or explicit, is re-checked against `canAccessWorkspace` before
 * touching disk — the scope argument only says *which* workspace is meant;
 * it never grants access to it.
 *
 * Deliberately no content-based check on `write_file` — see plan 0005's
 * corrected FS5 and `tool-classification.ts`'s header note.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Db } from "../../db/index.js";
import { resolveGroupTargetByLabel } from "../../identity/roles-repository.js";
import type { Logger } from "../../lib/logger.js";
import { sliceWithContinuation } from "../../lib/text-slice.js";
import type { Asker, ResourceScope, TurnScope } from "../../scope/types.js";
import { canAccessWorkspace } from "../../workspace/access.js";
import { ambientWorkspaceScope } from "../../workspace/scope.js";
import {
  openWorkspaceStore,
  WorkspacePathViolationError,
  WorkspaceQuotaExceededError,
} from "../../workspace/store.js";
import type { Jid } from "../../transport/types.js";
import {
  RESERVED_DIR_NAME,
  touchesReservedProfilePath,
} from "../browser/profile.js";

/**
 * **Not `"workspace"`, deliberately — that name is silently reserved by the
 * `claude` CLI itself.** Found 2026-08-14 via direct protocol-level tracing
 * (a temporary log in `vendor/rocky-proxy/claude-cli/src/transport.ts`
 * dumping every raw stream-json line, plus a bare, hand-invoked `claude
 * --mcp-config '{"mcpServers":{"workspace":...}}' --strict-mcp-config`
 * completely outside this codebase's own architecture): the CLI's own
 * `system`/`init` message carries an `mcp_server_errors` field —
 * `{"name":"workspace","type":"reserved_name","message":"\"workspace\" is a
 * reserved MCP server name and was not loaded"}` — that nothing in rocky-
 * proxy or this codebase was reading or surfacing anywhere. The server
 * config Anya built was always byte-for-byte correct (verified directly:
 * the exact `--mcp-config` JSON reaching the CLI genuinely included a
 * `workspace` entry, identical in shape to `memory`/`connections`/
 * `automations`, all of which connect fine); the CLI discarded it before
 * ever reaching the model, then never mentioned why. That silence is what
 * made the earlier live-testing (three separate mock:whatsapp turns where
 * Anya denied having any workspace tool at all) so hard to diagnose — every
 * layer this codebase controls was provably correct, and the actual failure
 * was one silent decision inside a binary this codebase doesn't own.
 * Renaming fixed it outright, confirmed both at the raw protocol level
 * (`mcp_servers` now reports `{"name":"anya_workspace","status":
 * "connected"}`) and end-to-end (a real mock:whatsapp turn wrote a real
 * file to real disk on request). Keep this name namespaced rather than a
 * bare generic noun, precisely because "workspace" looked like exactly the
 * kind of safe, obvious name that turned out not to be.
 */
export const WORKSPACE_MCP_SERVER_NAME = "anya_workspace";

/** The exact tool names registered below — see `tools/memory/server.ts`'s
 * header on why this is exported rather than re-derived. */
export const WORKSPACE_TOOL_NAMES = [
  "list_files",
  "read_file",
  "write_file",
  "delete_file",
] as const;

export interface WorkspaceToolServerHandle {
  readonly url: string;
  close(): Promise<void>;
}

export interface WorkspaceToolServerInput {
  readonly db: Db;
  /** The actual sender of the actual turn. Closed over, never a tool
   * input — same rule as every other self-authored server here. */
  readonly callerJid: Jid;
  readonly asker: Asker;
  /** `null` in a deployment with no organization row, which makes reaching a
   * *group* or *organisers* workspace by label impossible (nothing to
   * resolve a label against) — the caller's own private workspace still
   * works, matching `tools/connections/server.ts`'s same posture. */
  readonly organizationId: string | null;
  /** Where this turn is running — decides the ambient workspace and, via
   * `canAccessWorkspace`'s room-widening check, whether a shared workspace
   * is speakable here at all. Closed over, never a tool input. */
  readonly turn: TurnScope;
  readonly workspaceBaseDir: string;
  readonly workspaceQuotaBytes: number;
  readonly log: Logger;
}

const scopeTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("private") })
    .describe("The requester's own private workspace."),
  z.object({
    kind: z.literal("group"),
    label: z
      .string()
      .describe("The group's name, exactly as it is known in this chapter."),
  }),
  z
    .object({ kind: z.literal("organisers") })
    .describe("The organisers' shared workspace."),
]);

type ScopeTarget = z.infer<typeof scopeTargetSchema>;

async function resolveTargetScope(
  db: Db,
  callerJid: Jid,
  organizationId: string | null,
  ambient: ResourceScope,
  target: ScopeTarget | undefined,
): Promise<
  | { readonly ok: true; readonly scope: ResourceScope }
  | { readonly ok: false; readonly message: string }
> {
  if (target === undefined) return { ok: true, scope: ambient };

  if (target.kind === "private") {
    return { ok: true, scope: { kind: "private", ownerJid: callerJid } };
  }
  if (organizationId === null) {
    return {
      ok: false,
      message:
        "I'm not set up with a chapter here, so there's no such workspace.",
    };
  }
  if (target.kind === "organisers") {
    return { ok: true, scope: { kind: "organisers" } };
  }

  const resolved = await resolveGroupTargetByLabel(
    db,
    organizationId,
    target.label,
  );
  if (!resolved.ok) {
    return {
      ok: false,
      message:
        resolved.reason === "ambiguous"
          ? `More than one group matches "${target.label}" — I won't guess which one you meant.`
          : `I couldn't find a group called "${target.label}", so there's no such workspace.`,
    };
  }
  return { ok: true, scope: { kind: "group", groupJid: resolved.group.jid } };
}

const MAX_FILE_CHARS = 8_000;

/**
 * Decodes a file as UTF-8 text, or reports it as binary rather than printing
 * garbage. Not a real content-type sniff — a handful of replacement
 * characters can be an ordinary copy-paste artifact; a file that's *mostly*
 * replacement characters is binary data being decoded as if it weren't.
 */
function decodeTextOrNull(data: Buffer): string | null {
  if (data.length === 0) return "";
  const text = data.toString("utf8");
  const replacementCount = (text.match(/�/g) ?? []).length;
  if (replacementCount / text.length > 0.1) return null;
  return text;
}

/**
 * One slice of a file's text, self-describing whenever it isn't the whole
 * file.
 *
 * This replaced a plain `truncated()` on 2026-08-20 because the plain
 * version was a dead end that had just been closed one layer up and was
 * still open here. `tools/browser/`'s `save_page_text` writes a whole page
 * into a workspace file precisely so a long page isn't lost to a size cap —
 * but `read_file` then handed back its first 8,000 characters with
 * "[truncated — N more characters not shown]" and no way to ask for the N,
 * so the fragment came straight back, one layer down. A 19,000-character
 * transcript saved in full read back as 40% of itself, with the saving
 * tool's own description promising nothing had been lost.
 *
 * A file is *more* stable than a live page — a page is re-read on every
 * call, a file changes only if something writes to it — but not absolutely
 * so, and an earlier version of this comment claimed it was. A group-scope
 * workspace is shared, `agent/message-queue.ts` orders same-chat turns only,
 * and `tools/workspace/`'s scope selector lets a DM turn write into a group
 * workspace, so a concurrent turn genuinely can move a file under a paging
 * loop. The advice below says so, briefly — the same honesty `pageSlice`'s
 * own advice carries, just proportioned to how much likelier it is there.
 */
function fileSlice(text: string, fromChar: number): string {
  return sliceWithContinuation(text, fromChar, {
    maxChars: MAX_FILE_CHARS,
    noun: "file",
    continueAdvice: (next) =>
      `call read_file again with the same path and fromChar: ${next} to continue. ` +
      `If something else writes to this file in between, start again from the beginning.`,
  });
}

export async function startWorkspaceToolServer(
  input: WorkspaceToolServerInput,
): Promise<WorkspaceToolServerHandle> {
  const { db, callerJid, asker, organizationId, turn, log } = input;
  const ambient = ambientWorkspaceScope(turn);
  const mcp = new McpServer({
    name: WORKSPACE_MCP_SERVER_NAME,
    version: "1.0.0",
  });

  /** Resolves the target scope, checks entitlement, and hands back an open
   * store — or the one user-facing message to return instead. Every tool
   * handler below goes through this and nothing else touches `access.ts`
   * or `store.ts` directly, so the entitlement check can never be
   * accidentally skipped by a future tool. */
  async function openFor(target: ScopeTarget | undefined): Promise<
    | {
        readonly ok: true;
        readonly store: ReturnType<typeof openWorkspaceStore>;
        readonly scope: ResourceScope;
      }
    | { readonly ok: false; readonly message: string }
  > {
    const resolved = await resolveTargetScope(
      db,
      callerJid,
      organizationId,
      ambient,
      target,
    );
    if (!resolved.ok) return resolved;

    const allowed = await canAccessWorkspace(db, asker, turn, resolved.scope);
    if (!allowed) {
      log.debug(
        { senderJid: callerJid, scopeKind: resolved.scope.kind },
        "workspace: entitlement check refused this scope for this asker",
      );
      return {
        ok: false,
        message:
          "That workspace isn't something you can reach here, so nothing was done.",
      };
    }
    return {
      ok: true,
      scope: resolved.scope,
      store: openWorkspaceStore(
        input.workspaceBaseDir,
        input.workspaceQuotaBytes,
        resolved.scope,
      ),
    };
  }

  mcp.registerTool(
    "list_files" satisfies (typeof WORKSPACE_TOOL_NAMES)[number],
    {
      description:
        "Lists files and folders in a directory of a workspace — persistent storage that survives " +
        "between turns. Defaults to this conversation's own workspace (this DM's, or this group's " +
        "shared one); pass scope to reach a different one you've been given access to instead.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            'Directory to list, relative to the workspace root. Defaults to the root ("").',
          ),
        scope: scopeTargetSchema.optional(),
      },
    },
    async ({ path: relativeDir, scope }) => {
      if (
        relativeDir !== undefined &&
        touchesReservedProfilePath(relativeDir)
      ) {
        return {
          content: [
            {
              type: "text",
              text: "That path isn't part of this workspace's files.",
            },
          ],
        };
      }
      const opened = await openFor(scope);
      if (!opened.ok) {
        return { content: [{ type: "text", text: opened.message }] };
      }
      try {
        const entries = (await opened.store.list(relativeDir ?? ".")).filter(
          (name) => name !== RESERVED_DIR_NAME,
        );
        return {
          content: [
            {
              type: "text",
              text:
                entries.length === 0
                  ? "That directory is empty (or doesn't exist yet)."
                  : entries.join("\n"),
            },
          ],
        };
      } catch (err) {
        if (err instanceof WorkspacePathViolationError) {
          log.warn(
            { senderJid: callerJid, scopeKind: opened.scope.kind },
            "workspace: list_files rejected a path outside this workspace's root",
          );
          return {
            content: [
              {
                type: "text",
                text: "That path isn't valid for this workspace, so nothing was listed.",
              },
            ],
          };
        }
        log.error(
          { err, senderJid: callerJid, scopeKind: opened.scope.kind },
          "workspace: list_files failed unexpectedly",
        );
        throw err;
      }
    },
  );

  mcp.registerTool(
    "read_file" satisfies (typeof WORKSPACE_TOOL_NAMES)[number],
    {
      description:
        "Reads a text file's contents from a workspace. Defaults to this conversation's own " +
        "workspace; pass scope to reach a different one you've been given access to instead. A " +
        "file short enough to fit comes back whole; a longer one comes back one slice at a time, " +
        "and those slices say how many characters the file has in total and which slice you got, " +
        "so call this again with fromChar set to where the last slice ended to read the rest. " +
        "Nothing is stranded by the size limit. Binary files are reported as unreadable rather " +
        "than printed as garbled text.",
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe("File path, relative to the workspace root."),
        fromChar: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Character offset to start reading from. Omit for the start of the file. Use the " +
              "end offset the previous slice reported to continue where you left off.",
          ),
        scope: scopeTargetSchema.optional(),
      },
    },
    async ({ path: relativePath, fromChar, scope }) => {
      if (touchesReservedProfilePath(relativePath)) {
        return {
          content: [
            {
              type: "text",
              text: "That path isn't part of this workspace's files.",
            },
          ],
        };
      }
      const opened = await openFor(scope);
      if (!opened.ok) {
        return { content: [{ type: "text", text: opened.message }] };
      }
      try {
        const data = await opened.store.get(relativePath);
        if (data === null) {
          return {
            content: [
              {
                type: "text",
                text: "There's no file at that path in this workspace.",
              },
            ],
          };
        }
        const text = decodeTextOrNull(data);
        if (text === null) {
          return {
            content: [
              {
                type: "text",
                text: "That file doesn't look like text, so I can't read it out.",
              },
            ],
          };
        }
        if (text.length === 0) {
          // Otherwise this returns an empty tool result, which reads as a
          // failure rather than as a fact about the file. `save_page_text`
          // was hardened against the same shape in the same pass; this is
          // its read-side twin.
          return { content: [{ type: "text", text: "That file is empty." }] };
        }
        return {
          content: [{ type: "text", text: fileSlice(text, fromChar ?? 0) }],
        };
      } catch (err) {
        if (err instanceof WorkspacePathViolationError) {
          log.warn(
            { senderJid: callerJid, scopeKind: opened.scope.kind },
            "workspace: read_file rejected a path outside this workspace's root",
          );
          return {
            content: [
              {
                type: "text",
                text: "That path isn't valid for this workspace, so nothing was read.",
              },
            ],
          };
        }
        log.error(
          { err, senderJid: callerJid, scopeKind: opened.scope.kind },
          "workspace: read_file failed unexpectedly",
        );
        throw err;
      }
    },
  );

  mcp.registerTool(
    "write_file" satisfies (typeof WORKSPACE_TOOL_NAMES)[number],
    {
      description:
        "Creates or overwrites a text file in a workspace. Defaults to this conversation's own " +
        "workspace; pass scope to write into a different one you've been given access to instead. " +
        "Overwrites silently if the file already exists — check with list_files/read_file first if " +
        "that matters.",
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe("File path, relative to the workspace root."),
        content: z.string().describe("The file's full new contents."),
        scope: scopeTargetSchema.optional(),
      },
    },
    async ({ path: relativePath, content, scope }) => {
      if (touchesReservedProfilePath(relativePath)) {
        return {
          content: [
            {
              type: "text",
              text: "That path isn't part of this workspace's files.",
            },
          ],
        };
      }
      const opened = await openFor(scope);
      if (!opened.ok) {
        return { content: [{ type: "text", text: opened.message }] };
      }
      try {
        await opened.store.put(relativePath, Buffer.from(content, "utf8"));
        log.info(
          {
            senderJid: callerJid,
            scopeKind: opened.scope.kind,
            bytes: content.length,
          },
          "workspace: write_file wrote a file",
        );
        return {
          content: [{ type: "text", text: `Done — wrote ${relativePath}.` }],
        };
      } catch (err) {
        if (err instanceof WorkspacePathViolationError) {
          log.warn(
            { senderJid: callerJid, scopeKind: opened.scope.kind },
            "workspace: write_file rejected a path outside this workspace's root",
          );
          return {
            content: [
              {
                type: "text",
                text: "That path isn't valid for this workspace, so nothing was written.",
              },
            ],
          };
        }
        if (err instanceof WorkspaceQuotaExceededError) {
          log.info(
            {
              senderJid: callerJid,
              scopeKind: opened.scope.kind,
              bytes: content.length,
            },
            "workspace: write_file refused — this workspace is at its storage quota",
          );
          return {
            content: [
              {
                type: "text",
                text: "This workspace is at its storage limit, so that file couldn't be written. Something would need to be removed first.",
              },
            ],
          };
        }
        log.error(
          { err, senderJid: callerJid, scopeKind: opened.scope.kind },
          "workspace: write_file failed unexpectedly",
        );
        throw err;
      }
    },
  );

  mcp.registerTool(
    "delete_file" satisfies (typeof WORKSPACE_TOOL_NAMES)[number],
    {
      description:
        "Deletes a file from a workspace, permanently. Defaults to this conversation's own " +
        "workspace; pass scope to delete from a different one you've been given access to instead. " +
        "Deleting a file that doesn't exist is not an error.",
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe("File path, relative to the workspace root."),
        scope: scopeTargetSchema.optional(),
      },
    },
    async ({ path: relativePath, scope }) => {
      if (touchesReservedProfilePath(relativePath)) {
        return {
          content: [
            {
              type: "text",
              text: "That path isn't part of this workspace's files.",
            },
          ],
        };
      }
      const opened = await openFor(scope);
      if (!opened.ok) {
        return { content: [{ type: "text", text: opened.message }] };
      }
      try {
        await opened.store.deleteFile(relativePath);
        log.info(
          { senderJid: callerJid, scopeKind: opened.scope.kind },
          "workspace: delete_file deleted a file",
        );
        return {
          content: [{ type: "text", text: `Done — deleted ${relativePath}.` }],
        };
      } catch (err) {
        if (err instanceof WorkspacePathViolationError) {
          log.warn(
            { senderJid: callerJid, scopeKind: opened.scope.kind },
            "workspace: delete_file rejected a path outside this workspace's root",
          );
          return {
            content: [
              {
                type: "text",
                text: "That path isn't valid for this workspace, so nothing was deleted.",
              },
            ],
          };
        }
        log.error(
          { err, senderJid: callerJid, scopeKind: opened.scope.kind },
          "workspace: delete_file failed unexpectedly",
        );
        throw err;
      }
    },
  );

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  // Same upstream `exactOptionalPropertyTypes` mismatch as every other
  // self-authored server here — see `tools/memory/server.ts`'s comment.
  await mcp.connect(transport as unknown as Parameters<typeof mcp.connect>[0]);

  const httpServer: HttpServer = createServer((req, res) => {
    void transport.handleRequest(req, res).catch((err: unknown) => {
      log.error(
        { err, senderJid: callerJid },
        "workspace: MCP request handling failed",
      );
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
      "startWorkspaceToolServer: failed to bind an ephemeral 127.0.0.1 port",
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
