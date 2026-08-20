/**
 * The chat-facing half of plan 0004: `create_automation`, `list_automations`,
 * `revoke_automation`. `create_automation` is the *only* confirmation point
 * in the whole feature — once approved, `agent/automation-turn.ts` fires
 * this automation on its own, forever, until revoked (operator decision,
 * 2026-08-14: "automation should run by its own otherwise it makes no sense
 * to call it automated"). That makes this tool's own gate load-bearing in a
 * way most write-classified tools aren't: there is no second chance to
 * catch a mistake once this call returns.
 *
 * `callerJid`/`organizationId`/`groupJids` are closed over at construction
 * time, never accepted as tool arguments — the same absolute rule every
 * other self-authored server here follows.
 *
 * Every `shareWith` target is resolved by exact, case-insensitive match
 * (`identity/roles-repository.ts`'s existing resolvers) — never fuzzy, for
 * the same reason `tools/roles/server.ts` and `tools/connections/server.ts`
 * both refuse to guess: a loose match here would land a person's private
 * trigger data in front of the wrong audience.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { Cron } from "croner";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/index.js";
import { chapterGroups, roleTiers } from "../../db/schema.js";
import type { Logger } from "../../lib/logger.js";
import {
  loadDisplayNames,
  resolveGroupTargetByLabel,
  resolvePersonTargetByName,
  resolveRoleTierBySlug,
} from "../../identity/roles-repository.js";
import type { GrantSubject } from "../../scope/types.js";
import type { Jid } from "../../transport/types.js";
import type { SchedulerWaker } from "../../scheduler/waker.js";
import {
  createAutomation,
  loadActiveAutomations,
  revokeAutomation,
  type AutomationTriggerConfig,
} from "./repository.js";

export const AUTOMATIONS_MCP_SERVER_NAME = "automations";

export const AUTOMATIONS_TOOL_NAMES = [
  "create_automation",
  "list_automations",
  "revoke_automation",
] as const;

export interface AutomationsToolServerInput {
  readonly db: Db;
  readonly callerJid: Jid;
  readonly organizationId: string;
  /** For the same widen-to-group attenuation rule `scope/grants.ts`'s rule 3
   * and `tools/connections/server.ts`'s `canWidenConnectionScope` already
   * enforce: sharing a future automation's output into a group the creator
   * is not themselves in would hand out access they do not hold. Checked
   * once, at creation — a firing months later never re-checks it, so this
   * is the one point that has to catch it. */
  readonly groupJids: ReadonlySet<Jid>;
  readonly log: Logger;
  /** `null` when no organization is configured (mirrors this same file's
   * own `organizationId` being required rather than nullable at the type
   * level — a deployment with no org never mounts this server at all, per
   * `agent/turn.ts`'s own `deps.organizationId !== null` gate, so `null`
   * here only actually occurs for a caller — e.g. a future test — that
   * doesn't wire one up). See `scheduler/waker.ts`'s own header for why
   * this exists at all. */
  readonly scheduleWaker: SchedulerWaker | null;
}

const shareTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("group"),
    label: z
      .string()
      .describe("The group's name, exactly as known in this chapter."),
  }),
  z.object({
    kind: z.literal("person"),
    name: z
      .string()
      .describe("The person's name, as it appears in the directory."),
  }),
  z.object({
    kind: z.literal("role"),
    slug: z
      .string()
      .describe('A role tier\'s slug, e.g. "core" or "domain_lead".'),
  }),
]);

const triggerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("schedule"),
    cron: z
      .string()
      .describe(
        'A standard 5-field cron expression, e.g. "0 9 * * 1" for every Monday at 9am.',
      ),
  }),
  z.object({
    kind: z.literal("once"),
    at: z
      .string()
      .describe(
        "An absolute ISO 8601 timestamp. Fires exactly once, then stops — never recurs. If the " +
          'person said something relative ("in 2 hours", "tomorrow at 9am"), resolve it to an ' +
          "absolute timestamp yourself, using the current time and the chapter's timezone, before " +
          "calling this — never pass the relative phrase through as-is.",
      ),
  }),
  z.object({
    kind: z.literal("watch"),
    groupLabel: z
      .string()
      .describe(
        "Which group to watch for the keyword, exactly as known in this chapter. Must be a " +
          "group you're currently a member of.",
      ),
    keyword: z
      .string()
      .min(1)
      .describe(
        "The word or short phrase to watch for in that group's messages, case-insensitive. " +
          "Fires every time a new message contains it — there is no cooldown, so pick something " +
          "specific enough not to fire on every message.",
      ),
  }),
  z.object({
    kind: z.literal("event"),
    source: z
      .string()
      .describe(
        'A short tag identifying which external event feed this listens to, e.g. "sponsor-inbox" — agreed on with whoever set up the external trigger. Ask the person if they have not mentioned one.',
      ),
  }),
]);

type ShareTargetInput = z.infer<typeof shareTargetSchema>;

async function resolveShareTargets(
  db: Db,
  organizationId: string,
  groupJids: ReadonlySet<Jid>,
  targets: readonly ShareTargetInput[],
): Promise<
  | { readonly ok: true; readonly subjects: readonly GrantSubject[] }
  | { readonly ok: false; readonly message: string }
> {
  const subjects: GrantSubject[] = [];
  for (const target of targets) {
    if (target.kind === "group") {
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
              : `I couldn't find a group called "${target.label}", so nothing was created.`,
        };
      }
      if (!groupJids.has(resolved.group.jid)) {
        return {
          ok: false,
          message: `You're not currently a member of "${target.label}", so you can't share into it — nothing was created.`,
        };
      }
      subjects.push({ kind: "group", groupJid: resolved.group.jid });
    } else if (target.kind === "person") {
      const resolved = await resolvePersonTargetByName(
        db,
        organizationId,
        target.name,
      );
      if (!resolved.ok) {
        return {
          ok: false,
          message:
            resolved.reason === "ambiguous"
              ? `More than one person matches "${target.name}" — I won't guess which one you meant.`
              : `I couldn't find anyone called "${target.name}" in the directory, so nothing was created.`,
        };
      }
      subjects.push({ kind: "person", jid: resolved.contactJid });
    } else {
      const resolved = await resolveRoleTierBySlug(
        db,
        organizationId,
        target.slug,
      );
      if (!resolved) {
        return {
          ok: false,
          message: `I don't recognise a role called "${target.slug}", so nothing was created.`,
        };
      }
      subjects.push({ kind: "role", roleTierId: resolved.id });
    }
  }
  return { ok: true, subjects };
}

function describeTrigger(config: AutomationTriggerConfig): string {
  if ("cron" in config) return `on schedule "${config.cron}"`;
  if ("runAt" in config) return `once, at ${config.runAt}`;
  if (config.watch) return `watching for "${config.watch.keyword}"`;
  return `on event "${config.source}"`;
}

export async function startAutomationsToolServer(
  input: AutomationsToolServerInput,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const { db, callerJid, organizationId, groupJids, log, scheduleWaker } =
    input;
  const mcp = new McpServer({
    name: AUTOMATIONS_MCP_SERVER_NAME,
    version: "1.0.0",
  });

  mcp.registerTool(
    "create_automation" satisfies (typeof AUTOMATIONS_TOOL_NAMES)[number],
    {
      description:
        "Sets up a standing automation that fires on its own from then on — on a schedule, or " +
        "whenever a matching external event arrives — with NO further confirmation per firing. " +
        "This one call is the only chance to get it right: check the trigger, the instructions, " +
        "and who it will be shared with all make sense before calling this, and say so plainly " +
        "to the person first. Never invent an event source tag — ask if they haven't named one.",
      inputSchema: {
        label: z
          .string()
          .describe('A short human label, e.g. "Sponsor doc automation".'),
        trigger: triggerSchema,
        instructions: z
          .string()
          .describe(
            "The fixed task to do on every firing — this never changes per firing, so be specific.",
          ),
        shareWith: z
          .array(shareTargetSchema)
          .describe(
            "Who any document this automation creates should be shared with. Applied automatically after every firing — never decided in the moment. Empty means private to the owner only.",
          ),
        postTo: z
          .object({
            label: z
              .string()
              .describe("The group's name, exactly as known in this chapter."),
          })
          .optional()
          .describe(
            "If set, lets this automation post its output directly into this group chat on every firing, in addition to (or instead of) creating a private document. The destination is fixed here and can never change per firing. Requires you to currently be a member of that group.",
          ),
      },
    },
    async ({ label, trigger, instructions, shareWith, postTo }) => {
      if (trigger.kind === "schedule") {
        try {
          new Cron(trigger.cron);
        } catch (err: unknown) {
          log.debug(
            { err, senderJid: callerJid },
            "automations: create_automation rejected an invalid cron expression",
          );
          return {
            content: [
              {
                type: "text",
                text: `"${trigger.cron}" isn't a valid cron expression, so nothing was created.`,
              },
            ],
          };
        }
      }

      let onceAt: Date | null = null;
      if (trigger.kind === "once") {
        const parsed = new Date(trigger.at);
        if (Number.isNaN(parsed.getTime())) {
          return {
            content: [
              {
                type: "text",
                text: `"${trigger.at}" isn't a valid timestamp, so nothing was created.`,
              },
            ],
          };
        }
        if (parsed.getTime() <= Date.now()) {
          return {
            content: [
              {
                type: "text",
                text: "That time is in the past, so nothing was created — a one-time automation needs a future timestamp.",
              },
            ],
          };
        }
        onceAt = parsed;
      }

      let watchGroupJid: Jid | null = null;
      if (trigger.kind === "watch") {
        const resolvedGroup = await resolveGroupTargetByLabel(
          db,
          organizationId,
          trigger.groupLabel,
        );
        if (!resolvedGroup.ok) {
          return {
            content: [
              {
                type: "text",
                text:
                  resolvedGroup.reason === "ambiguous"
                    ? `More than one group matches "${trigger.groupLabel}" — I won't guess which one you meant.`
                    : `I couldn't find a group called "${trigger.groupLabel}", so nothing was created.`,
              },
            ],
          };
        }
        if (!groupJids.has(resolvedGroup.group.jid)) {
          return {
            content: [
              {
                type: "text",
                text: `You're not currently a member of "${trigger.groupLabel}", so you can't set up a watch there — nothing was created.`,
              },
            ],
          };
        }
        watchGroupJid = resolvedGroup.group.jid;
      }

      const resolved = await resolveShareTargets(
        db,
        organizationId,
        groupJids,
        shareWith,
      );
      if (!resolved.ok) {
        return { content: [{ type: "text", text: resolved.message }] };
      }

      let postTarget: { groupJid: Jid } | null = null;
      if (postTo) {
        const resolvedGroup = await resolveGroupTargetByLabel(
          db,
          organizationId,
          postTo.label,
        );
        if (!resolvedGroup.ok) {
          return {
            content: [
              {
                type: "text",
                text:
                  resolvedGroup.reason === "ambiguous"
                    ? `More than one group matches "${postTo.label}" — I won't guess which one you meant.`
                    : `I couldn't find a group called "${postTo.label}", so nothing was created.`,
              },
            ],
          };
        }
        if (!groupJids.has(resolvedGroup.group.jid)) {
          return {
            content: [
              {
                type: "text",
                text: `You're not currently a member of "${postTo.label}", so you can't set up posting into it — nothing was created.`,
              },
            ],
          };
        }
        postTarget = { groupJid: resolvedGroup.group.jid };
      }

      let triggerConfig: AutomationTriggerConfig;
      let triggerKind: "schedule" | "event";
      switch (trigger.kind) {
        case "schedule":
          triggerConfig = { cron: trigger.cron };
          triggerKind = "schedule";
          break;
        case "once":
          if (!onceAt) throw new Error("unreachable: onceAt validated above");
          triggerConfig = { runAt: onceAt.toISOString() };
          triggerKind = "schedule";
          break;
        case "watch":
          if (!watchGroupJid) {
            throw new Error("unreachable: watchGroupJid validated above");
          }
          triggerConfig = {
            source: `watch:${randomUUID()}`,
            watch: {
              groupJid: watchGroupJid,
              keyword: trigger.keyword.trim().toLowerCase(),
            },
          };
          triggerKind = "event";
          break;
        case "event":
          triggerConfig = { source: trigger.source };
          triggerKind = "event";
          break;
      }

      const created = await createAutomation(db, {
        organizationId,
        ownerJid: callerJid,
        label,
        triggerKind,
        triggerConfig,
        instructions,
        shareTargets: resolved.subjects,
        createdBy: callerJid,
        postTarget,
      });

      log.info(
        {
          senderJid: callerJid,
          automationId: created.id,
          triggerKind: trigger.kind,
          shareTargetCount: resolved.subjects.length,
          hasPostTarget: postTarget !== null,
        },
        "automations: create_automation created a new standing automation",
      );

      // Pull the scheduler's next wake-up forward immediately if this new
      // automation is due sooner than whatever's already armed — otherwise
      // it would sit unnoticed until the next coarse poll (`index.ts`'s
      // `AUTOMATION_SCHEDULER_INTERVAL_MS`). Only `"schedule"`-kind
      // automations have a precomputable due time; a `watch` automation's
      // own arrival is inherently unpredictable, so there's nothing to
      // arm here for it — it wakes the scheduler itself, on match
      // (`agent/handle-message.ts`).
      if (triggerKind === "schedule" && "runAt" in triggerConfig) {
        scheduleWaker?.wakeAt(new Date(triggerConfig.runAt));
      } else if (triggerKind === "schedule" && "cron" in triggerConfig) {
        const next = new Cron(triggerConfig.cron).nextRun(new Date());
        if (next) scheduleWaker?.wakeAt(next);
      }

      return {
        content: [
          {
            type: "text",
            text:
              `Done — "${label}" is active, ${describeTrigger(triggerConfig)}` +
              (postTarget ? `, posting directly into "${postTo?.label}"` : "") +
              `.`,
          },
        ],
      };
    },
  );

  mcp.registerTool(
    "list_automations" satisfies (typeof AUTOMATIONS_TOOL_NAMES)[number],
    {
      description: "Lists the requester's own active automations.",
      inputSchema: {},
    },
    async () => {
      const all = await loadActiveAutomations(db, organizationId);
      const mine = all.filter((a) => a.ownerJid === callerJid);
      if (mine.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "You don't have any active automations right now.",
            },
          ],
        };
      }

      const allShareJids = mine.flatMap((a) =>
        a.shareTargets.filter((t) => t.kind === "person").map((t) => t.jid),
      );
      const displayNames = await loadDisplayNames(
        db,
        organizationId,
        allShareJids,
      );

      const lines = await Promise.all(
        mine.map(async (a) => {
          const shareDescriptions = await Promise.all(
            a.shareTargets.map(async (t) => {
              if (t.kind === "person") return displayNames.get(t.jid) ?? t.jid;
              if (t.kind === "group") {
                const [group] = await db
                  .select({ label: chapterGroups.label })
                  .from(chapterGroups)
                  .where(eq(chapterGroups.jid, t.groupJid));
                return group?.label ?? t.groupJid;
              }
              const [tier] = await db
                .select({ name: roleTiers.name })
                .from(roleTiers)
                .where(eq(roleTiers.id, t.roleTierId));
              return tier?.name ?? t.roleTierId;
            }),
          );
          const shareSummary =
            shareDescriptions.length === 0
              ? "private, not shared"
              : shareDescriptions.join(", ");
          let postSummary = "";
          if (a.postTarget) {
            const [group] = await db
              .select({ label: chapterGroups.label })
              .from(chapterGroups)
              .where(eq(chapterGroups.jid, a.postTarget.groupJid));
            postSummary = ` — also posts directly into: ${group?.label ?? a.postTarget.groupJid}`;
          }
          return `- "${a.label}" (id ${a.id}) — ${describeTrigger(a.triggerConfig)} — shared with: ${shareSummary}${postSummary}`;
        }),
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  mcp.registerTool(
    "revoke_automation" satisfies (typeof AUTOMATIONS_TOOL_NAMES)[number],
    {
      description:
        "Revokes one of the requester's own automations — it stops firing immediately.",
      inputSchema: {
        automationId: z
          .string()
          .describe("The automation's id, from list_automations."),
      },
    },
    async ({ automationId }) => {
      const revoked = await revokeAutomation(
        db,
        () => new Date(),
        automationId,
        callerJid,
      );
      log.info(
        { senderJid: callerJid, automationId, revoked },
        "automations: revoke_automation processed",
      );
      return {
        content: [
          {
            type: "text",
            text: revoked
              ? "Done — that automation is revoked and will not fire again."
              : "I couldn't find an active automation like that owned by you, so nothing was changed.",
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
      log.error(
        { err, senderJid: callerJid },
        "automations: MCP request handling failed",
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
      "startAutomationsToolServer: failed to bind an ephemeral 127.0.0.1 port",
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
