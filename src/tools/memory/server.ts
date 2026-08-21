/**
 * The self-authored MCP server behind `forget`/`share`/`who_can_see`/
 * `undo_last_change` — natural-language-invokable (the model calls these as
 * tools; there is no slash command to type), but self-service only,
 * absolutely: none of these ever accept a caller identity as input.
 * `callerJid` is closed over here, at construction time, from the actual
 * sender of the actual turn — the model cannot argue its way into acting on
 * a different person's record no matter what the conversation says, because
 * there is no parameter through which it could even try.
 *
 * `whatdoyouknow` and `who_is` — this server's own read-side tools until
 * 2026-08-21 — moved to `tools/recall/server.ts`'s single consolidated
 * `recall` tool, alongside `search_chat_history`. See that file's own
 * header for why (a real incident showed the cost of one narrow tool per
 * question, and every comparable system checked converges on a small
 * number of general retrieval tools instead). What's left here is
 * write/audit-shaped — a different question from "search for something,"
 * and kept as its own server for exactly that reason.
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
import type { Logger } from "../../lib/logger.js";
import { forgetMemory, restoreSupersededMemory } from "../../memory/repository.js";
import { describeAudience, shareMemory, type ShareFailure } from "../../scope/index.js";
import type { TurnScope } from "../../scope/index.js";
import type { Asker, GrantSubject } from "../../scope/index.js";
import type { Jid } from "../../transport/types.js";

export const MEMORY_MCP_SERVER_NAME = "memory";

/** The exact tool names registered below — the one source of truth
 * `agent/capabilities.ts` qualifies for `allowedTools` and
 * `tool-classification.ts` classifies, so renaming a tool here can't drift
 * out of sync with either. */
export const MEMORY_TOOL_NAMES = ["forget", "share", "undo_last_change", "who_can_see"] as const;

export interface MemoryToolServerHandle {
  readonly url: string;
  close(): Promise<void>;
}

export interface MemoryToolServerInput {
  readonly db: Db;
  /** The actual sender of the actual turn. Closed over, never a tool input —
   * see this file's header. */
  readonly callerJid: Jid;
  /** The same `Asker` the turn already resolved. `share` needs the group
   * memberships (attenuation, rule 3) and the role tiers (grant matching), and
   * both must come from the turn rather than from anything the model says. */
  readonly asker: Asker;
  /** `null` in a deployment with no organization row, which makes sharing
   * impossible rather than unrestricted: groups, people and roles are all
   * org-scoped, so there is nothing to resolve a target against. */
  readonly organizationId: string | null;
  /**
   * Where this turn is running. Closed over, never a tool input — the same rule
   * as `callerJid`: which room a conversation is in is not something a tool
   * argument may assert, or the room half of visibility would be advisory.
   *
   * This is what lets the whole server run in a group. It used to be DM-only in
   * `turn.ts`, because `whatdoyouknow` (now `recall`) was unconditional and
   * printed `private` rows into group chat. Scoping the answer is the fix;
   * withholding the tool was not.
   */
  readonly turn: TurnScope;
  /** Whether the caller holds `memory_promote`. Decides only whether they may
   * share **someone else's** row — sharing your own never needs it (rule 1). */
  readonly hasShareCapability: boolean;
  readonly log: Logger;
}

/**
 * What Anya says for each way a share can fail.
 *
 * Written out per case rather than echoing a code, because these are genuinely
 * different situations for the person in front of her and collapsing them would
 * make her sound either evasive or wrong. In particular `target_not_found` must
 * not be phrased as a refusal — nothing was denied, the name just is not there —
 * and `target_ambiguous` has to name the problem, since the human is the only
 * one who can resolve it.
 */
function describeShareFailure(failure: ShareFailure): string {
  switch (failure) {
    case "memory_not_found":
      return "I couldn't find that memory, so nothing was shared. Check the id with recall.";
    case "not_visible_to_sharer":
      return "That isn't something you can see, so it isn't yours to share. Nothing was changed.";
    case "scope_not_shareable":
      return "That's one of my own internal notes, not a record about a person, so it can't be shared.";
    case "target_not_found":
      return "I couldn't find anyone or anything by that name, so nothing was shared. Nothing is wrong with the request — I just can't match the name.";
    case "target_ambiguous":
      return "More than one match for that name, and I won't guess which one you meant. Tell me exactly which, and I'll share it then.";
    case "target_group_not_joined":
      return "You're not in that group yourself, so I can't share it there — that would give away access you don't have.";
    case "reached_via_grant_only":
      return "You can see that only because someone shared it with you, and a share can't be passed along. Ask whoever shared it with you.";
    case "not_owner_and_no_capability":
      return "That isn't your own record, and you don't have the permission to share someone else's. Nothing was changed.";
  }
}

/**
 * The `share` tool's target shape — a discriminated union rather than three
 * optional fields, so "share with the design group" cannot arrive as a
 * person named "design group" simply because two fields were both filled
 * in. Named so plan 0006 D10's `targets` array can reuse it directly rather
 * than duplicating the union inline.
 */
const shareTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("group"),
    label: z.string().describe("The group's name, as it is known in this chapter."),
  }),
  z.object({
    kind: z.literal("person"),
    name: z.string().describe("The person's name, as it appears in the directory."),
  }),
  z.object({
    kind: z.literal("role"),
    roleSlug: z.string().describe("The role's name, e.g. core."),
  }),
]);

/**
 * At most this many targets in one `share` call — plan 0006 D10. Nothing in
 * the plan requires a specific number; this matches this codebase's own
 * existing convention of bounding a model-facing array rather than trusting
 * it unbounded (`extract.ts`'s `MAX_CANDIDATES_PER_MESSAGE`).
 */
const MAX_SHARE_TARGETS = 10;

function describeSubject(subject: GrantSubject): string {
  switch (subject.kind) {
    case "person":
      return "that person";
    case "group":
      return "that group";
    case "role":
      return "everyone with that role";
  }
}

export async function startMemoryToolServer(
  input: MemoryToolServerInput,
): Promise<MemoryToolServerHandle> {
  const { db, callerJid, log } = input;
  // One undo per turn, latched here rather than left to the model.
  //
  // `undo_last_change` is `immediate` — pre-approved, so nothing asks before
  // each call — and each call unwinds one supersession *and* tombstones the row
  // that replaced it, which removes that row from the next call's candidate set.
  // So N sequential calls unwind N supersessions, and a model told "undo
  // everything you noted today" will loop until the 24-hour window is empty. The
  // classification criterion holds per call and not per turn; this makes it hold
  // per turn too. Closed over for the same reason `callerJid` is: the model must
  // not be able to reset it by argument, because there is no argument.
  let undoUsedThisTurn = false;
  const mcp = new McpServer({ name: MEMORY_MCP_SERVER_NAME, version: "1.0.0" });

  mcp.registerTool(
    "forget" satisfies (typeof MEMORY_TOOL_NAMES)[number],
    {
      description:
        "Tombstones one specific remembered fact by its id, permanently, for the person you're " +
        "talking to. Only ever affects the asker's own record — never anyone else's, no matter " +
        "what id is given. Look up the id via recall first; never guess one, and never " +
        "reuse an id you only remember from earlier in the conversation — call recall " +
        "fresh instead. Confirm what you're forgetting to the person by its content, not its id.",
      inputSchema: {
        memoryId: z.string().describe("The exact memory id, as shown by recall."),
        reason: z
          .string()
          .describe("A short note on why this is being forgotten, kept for the audit trail."),
      },
    },
    async ({ memoryId, reason }) => {
      const { result, grantsRevoked } = await forgetMemory(
        db,
        callerJid,
        memoryId,
        reason,
        new Date(),
      );
      if (result !== "forgotten") {
        log.debug(
          { memoryId, result },
          "memory: forget called for an id not found in the caller's own record — nothing changed",
        );
        return {
          content: [
            {
              type: "text",
              text: "I couldn't find that as one of your own remembered facts, so nothing was changed.",
            },
          ],
        };
      }
      log.info({ memoryId, grantsRevoked }, "memory: fact forgotten");
      // Said out loud rather than left implicit. Someone forgetting a row they
      // had shared needs to know the sharing stopped too — and, just as
      // importantly, needs to know what forgetting cannot do: a revoke stops
      // future reads and cannot un-read what someone already saw (S13).
      const text =
        grantsRevoked === 0
          ? "Done — that's been forgotten."
          : `Done — that's been forgotten, and I've stopped ${
              grantsRevoked === 1 ? "the one share" : `all ${grantsRevoked} shares`
            } of it. Anyone who already read it still read it; I can only stop it being shown again.`;
      return { content: [{ type: "text", text }] };
    },
  );

  mcp.registerTool(
    "share" satisfies (typeof MEMORY_TOOL_NAMES)[number],
    {
      description:
        "Shares one specific remembered fact, by its id, with one or more named groups, named " +
        "people, or roles. Widens who may see that one fact; it never changes the fact itself and " +
        "never shares anything else. Look the id up with recall first; never guess one, " +
        "and never reuse an id you only remember from earlier in the conversation — call " +
        "recall fresh instead, even if you looked it up a few turns ago. Name each target " +
        "the way a person would say it — the group's name, the person's name, the role's name — " +
        "and if a name doesn't match anything I will tell you rather than pick something close. " +
        "Pass more than one target to share with several people/groups/roles at once — each is " +
        "resolved and reported on independently, so one bad name never blocks the others. " +
        "Describe the fact you're sharing to the person by its content, never by its id.",
      inputSchema: {
        memoryId: z.string().describe("The exact memory id, as shown by recall."),
        targets: z
          .array(shareTargetSchema)
          .min(1)
          .max(MAX_SHARE_TARGETS)
          .describe("Who to share it with — one or more targets."),
        reason: z
          .string()
          .describe("A short note on why this is being shared, kept for the audit trail."),
      },
    },
    async ({ memoryId, targets, reason }) => {
      if (input.organizationId === null) {
        log.debug(
          { memoryId },
          "memory: share refused — no organization configured for this deployment",
        );
        return {
          content: [
            {
              type: "text",
              text: "I'm not set up with a chapter here, so there's nobody to share with. Nothing was changed.",
            },
          ],
        };
      }
      const organizationId = input.organizationId;

      // Every target independently resolved and gated — unlike
      // `automations.shareTargets` (pre-resolved once at creation and
      // trusted at every later firing), these are names a human just typed
      // in the moment, so each one still goes through `shareMemory`'s own
      // `resolveShareTarget` + `canShare` exactly as the single-target path
      // always has. A duplicate or a mix of good and bad names must not
      // fail the whole call — each target's outcome is independent and
      // reported on its own line, never collapsed into one pass/fail.
      const lines: string[] = [];
      for (const target of targets) {
        const outcome = await shareMemory(db, input.asker, {
          organizationId,
          memoryId,
          target,
          hasShareCapability: input.hasShareCapability,
          reason,
        });

        if (!outcome.ok) {
          log.debug(
            { memoryId, targetKind: target.kind, failure: outcome.failure },
            "memory: share target resolution failed",
          );
          lines.push(describeShareFailure(outcome.failure));
          continue;
        }

        log.info(
          {
            memoryId,
            targetKind: outcome.subject.kind,
            created: outcome.created,
          },
          "memory: share outcome",
        );
        const who = describeSubject(outcome.subject);
        // "Already shared" is reported as its own outcome rather than as
        // success — saying "done" when nothing happened would let someone
        // believe they had just re-shared something they had in fact
        // shared last week, and the audit trail would disagree with what
        // Anya said.
        lines.push(
          outcome.created
            ? `Done — ${who} can see that one now.`
            : `That was already shared with ${who}, so nothing changed.`,
        );
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  mcp.registerTool(
    "undo_last_change" satisfies (typeof MEMORY_TOOL_NAMES)[number],
    {
      description:
        "Undoes the most recent replacement in the record of the person you're talking to — restores " +
        "what was there before and removes what replaced it. Use this when they say a remembered " +
        "fact is wrong, or that they never said it. Takes no input: it always acts on the asker's " +
        "own record and only on the most recent replacement.",
    },
    async () => {
      if (undoUsedThisTurn) {
        log.debug({}, "memory: undo_last_change refused — already used once this turn");
        return {
          content: [
            {
              type: "text",
              text: "I've already undone one change just now. Tell me if there's another and I'll take it one at a time — I won't unwind a whole run of them at once.",
            },
          ],
        };
      }
      undoUsedThisTurn = true;
      const { result, restoredContent } = await restoreSupersededMemory(
        db,
        callerJid,
        () => new Date(),
      );
      log.info({ result }, "memory: undo_last_change executed");
      const text =
        result === "restored"
          ? `Done — put back: "${restoredContent}". What replaced it has been removed.`
          : "There's no recent replacement in your record to undo, so nothing was changed.";
      return { content: [{ type: "text", text }] };
    },
  );

  mcp.registerTool(
    "who_can_see" satisfies (typeof MEMORY_TOOL_NAMES)[number],
    {
      description:
        "Says who can currently see one remembered fact: its base audience, plus anyone it has been " +
        "shared with. Use this whenever someone asks whether something is still shared, or who knows " +
        "it — never answer that from the conversation, because shares are added and revoked between " +
        "turns. Look the id up with recall first, fresh — never reuse one remembered from " +
        "earlier in the conversation. Refer to the fact by its content when speaking to the person.",
      inputSchema: {
        memoryId: z.string().describe("The exact memory id, as shown by recall."),
      },
    },
    async ({ memoryId }) => {
      const result = await describeAudience(
        db,
        input.asker,
        input.turn,
        memoryId,
        input.organizationId,
      );
      log.debug({ memoryId, found: result.ok }, "memory: who_can_see queried");
      if (!result.ok) {
        return {
          content: [
            {
              type: "text",
              text: "I can't find that record, or it isn't something you can see here — either way there's nothing I can tell you about who it reaches.",
            },
          ],
        };
      }
      const shared =
        result.sharedWith.length === 0
          ? "It hasn't been shared with anyone beyond that."
          : `It has also been shared with: ${result.sharedWith.join("; ")}.`;
      return {
        content: [
          {
            type: "text",
            text: `Base audience: ${result.baseAudience}. ${shared}`,
          },
        ],
      };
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
    throw new Error("startMemoryToolServer: failed to bind an ephemeral 127.0.0.1 port");
  }

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close(): Promise<void> {
      await transport.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
