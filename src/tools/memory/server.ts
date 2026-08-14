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
import {
  forgetMemory,
  getOwnRecord,
  restoreSupersededMemory,
} from "../../memory/repository.js";
import {
  describeAudience,
  shareMemory,
  type ShareFailure,
} from "../../scope/index.js";
import type { TurnScope } from "../../scope/index.js";
import type { Asker, GrantSubject } from "../../scope/index.js";
import type { Jid } from "../../transport/types.js";

export const MEMORY_MCP_SERVER_NAME = "memory";

/** The exact tool names registered below — the one source of truth
 * `agent/capabilities.ts` qualifies for `allowedTools` and
 * `tool-classification.ts` classifies, so renaming a tool here can't drift
 * out of sync with either. */
export const MEMORY_TOOL_NAMES = [
  "whatdoyouknow",
  "forget",
  "share",
  "undo_last_change",
  "who_can_see",
] as const;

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
   * `turn.ts`, because `whatdoyouknow` was unconditional and printed `private`
   * rows into group chat. Scoping the answer is the fix; withholding the tool
   * was not.
   */
  readonly turn: TurnScope;
  /** Whether the caller holds `memory_promote`. Decides only whether they may
   * share **someone else's** row — sharing your own never needs it (rule 1). */
  readonly hasShareCapability: boolean;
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
      return "I couldn't find that memory, so nothing was shared. Check the id with whatdoyouknow.";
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

/**
 * Renders the record, and — when asked in a group — says plainly that there is
 * more and where to get it.
 *
 * The withheld part is reported as a bare count, never as content. That is the
 * whole reason this tool can be offered in a group at all: the *room* half of
 * visibility decides what may be read out, while the person keeps their right to
 * inspect everything, in a DM where the room is narrow enough to allow it.
 *
 * The count is deliberately said out loud rather than silently omitted. A person
 * shown three of their eight records with no hint of the other five would
 * reasonably conclude that three is all Anya has — which would make her answer
 * misleading while every individual line in it was true.
 */
function formatOwnRecord(
  record: Awaited<ReturnType<typeof getOwnRecord>>,
): string {
  const { rows, hiddenHereCount } = record;
  // The notice leads, and is phrased as an instruction rather than a trailing
  // parenthetical. It used to trail the list in brackets and the model treated
  // it as optional colour: shown two of three rows with `hiddenHereCount: 1`,
  // Anya told the whole group "that's the file so far, nothing more hidden away,
  // promise" — a confident assurance contradicting the very tool result that
  // carried the count. Observed 2026-08-13, not hypothesised.
  //
  // A bare number is not self-evidently important to a model optimising for a
  // friendly reply, so this says what must be done with it.
  const notice =
    hiddenHereCount === 0
      ? ""
      : `IMPORTANT — ${hiddenHereCount} further ${
          hiddenHereCount === 1 ? "record" : "records"
        } about this person exist and may NOT be read out in this chat. You must say that ${
          hiddenHereCount === 1
            ? "one more record exists"
            : `${hiddenHereCount} more records exist`
        }, and offer to go through everything in a direct message. Do not claim this list is complete; do not say "that's everything" or "nothing else".\n\n`;

  if (rows.length === 0) {
    return hiddenHereCount === 0
      ? "Nothing is currently remembered about you."
      : `${notice}Nothing about this person can be read out in this chat.`;
  }

  return (
    notice +
    rows
      .map(
        (r) =>
          `- [${r.id}] (${r.kind}, ${r.scope}) ${r.content} — recorded ${r.observedAt.toISOString().slice(0, 10)}`,
      )
      .join("\n")
  );
}

export async function startMemoryToolServer(
  input: MemoryToolServerInput,
): Promise<MemoryToolServerHandle> {
  const { db, callerJid } = input;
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
    "whatdoyouknow" satisfies (typeof MEMORY_TOOL_NAMES)[number],
    {
      description:
        "Lists everything currently remembered about the person you're talking to, with sources. " +
        "Takes no input — this always shows the asker's own record; it has no way to look up " +
        "anyone else's.",
    },
    async () => {
      const record = await getOwnRecord(db, callerJid, input.turn);
      return { content: [{ type: "text", text: formatOwnRecord(record) }] };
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
      const { result, grantsRevoked } = await forgetMemory(
        db,
        callerJid,
        memoryId,
        reason,
        new Date(),
      );
      if (result !== "forgotten") {
        return {
          content: [
            {
              type: "text",
              text: "I couldn't find that as one of your own remembered facts, so nothing was changed.",
            },
          ],
        };
      }
      // Said out loud rather than left implicit. Someone forgetting a row they
      // had shared needs to know the sharing stopped too — and, just as
      // importantly, needs to know what forgetting cannot do: a revoke stops
      // future reads and cannot un-read what someone already saw (S13).
      const text =
        grantsRevoked === 0
          ? "Done — that's been forgotten."
          : `Done — that's been forgotten, and I've stopped ${
              grantsRevoked === 1
                ? "the one share"
                : `all ${grantsRevoked} shares`
            } of it. Anyone who already read it still read it; I can only stop it being shown again.`;
      return { content: [{ type: "text", text }] };
    },
  );

  mcp.registerTool(
    "share" satisfies (typeof MEMORY_TOOL_NAMES)[number],
    {
      description:
        "Shares one specific remembered fact, by its id, with a named group, a named person, or " +
        "everyone holding a named role. Widens who may see that one fact; it never changes the " +
        "fact itself and never shares anything else. Look the id up with whatdoyouknow first; " +
        "never guess one. Name the target the way a person would say it — the group's name, the " +
        "person's name, the role's name — and if the name doesn't match anything I will tell you " +
        "rather than pick something close.",
      inputSchema: {
        memoryId: z
          .string()
          .describe("The exact memory id, as shown by whatdoyouknow."),
        // A discriminated union rather than three optional fields, so "share
        // with the design group" cannot arrive as a person named "design
        // group" simply because two fields were both filled in.
        target: z
          .discriminatedUnion("kind", [
            z.object({
              kind: z.literal("group"),
              label: z
                .string()
                .describe("The group's name, as it is known in this chapter."),
            }),
            z.object({
              kind: z.literal("person"),
              name: z
                .string()
                .describe("The person's name, as it appears in the directory."),
            }),
            z.object({
              kind: z.literal("role"),
              roleSlug: z.string().describe("The role's name, e.g. core."),
            }),
          ])
          .describe("Who to share it with."),
        reason: z
          .string()
          .describe(
            "A short note on why this is being shared, kept for the audit trail.",
          ),
      },
    },
    async ({ memoryId, target, reason }) => {
      if (input.organizationId === null) {
        return {
          content: [
            {
              type: "text",
              text: "I'm not set up with a chapter here, so there's nobody to share with. Nothing was changed.",
            },
          ],
        };
      }

      const outcome = await shareMemory(db, input.asker, {
        organizationId: input.organizationId,
        memoryId,
        target,
        hasShareCapability: input.hasShareCapability,
        reason,
      });

      if (!outcome.ok) {
        return {
          content: [
            { type: "text", text: describeShareFailure(outcome.failure) },
          ],
        };
      }

      const who = describeSubject(outcome.subject);
      // "Already shared" is reported as its own outcome rather than as success.
      // Saying "done" when nothing happened would let someone believe they had
      // just re-shared something they had in fact shared last week — and the
      // audit trail would disagree with what Anya said.
      const text = outcome.created
        ? `Done — ${who} can see that one now. Nothing else was shared.`
        : `That was already shared with ${who}, so nothing changed.`;
      return { content: [{ type: "text", text }] };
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
        "turns. Look the id up with whatdoyouknow first.",
      inputSchema: {
        memoryId: z
          .string()
          .describe("The exact memory id, as shown by whatdoyouknow."),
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
