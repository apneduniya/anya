/**
 * The self-authored MCP server behind `roster` — one general tool for
 * structured membership/role questions ("who's in X", "how many hold role
 * Y"), added 2026-08-21 alongside `tools/recall/`. Deliberately not the
 * narrow "count group members" tool a real question first suggested: that
 * shape (one tool per specific question) is exactly what
 * `tools/recall/server.ts`'s own header explains comparable systems avoid.
 * This answers any group-or-role structured question by resolving `target`
 * against this chapter's own configured groups first, then its role tiers
 * — the same "one tool, general within one coherent question type" shape
 * Hermes Agent's Holographic memory provider uses (one tool, `fact_store`,
 * with sub-operations as parameters rather than separate tools per
 * operation).
 *
 * A structured count/list is a categorically different question shape from
 * `recall`'s free-text search — "how many" has one deterministic right
 * answer (`rows.length`, never asked of the model), not a ranked set of
 * plausibly-relevant hits — which is why this is its own tool rather than a
 * third mode folded into `recall`.
 *
 * Universal, no capability gate — same posture as `who_is` (now `recall`'s
 * `about` mode): a WhatsApp group's own member list is already visible to
 * any member through WhatsApp's native UI, and a role tier's holders are a
 * leadership-structure fact, not a secret this tool would newly expose.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { resolveGroupTargetByLabel } from "../../identity/roles-repository.js";
import type { Db } from "../../db/index.js";
import {
  contacts,
  directoryProfiles,
  groupParticipants,
  roleGrants,
  roleTiers,
} from "../../db/schema.js";
import type { Logger } from "../../lib/logger.js";

export const ROSTER_MCP_SERVER_NAME = "roster";
export const ROSTER_TOOL_NAMES = ["roster"] as const;

export interface RosterToolServerHandle {
  readonly url: string;
  close(): Promise<void>;
}

export interface RosterToolServerInput {
  readonly db: Db;
  readonly organizationId: string | null;
  readonly log: Logger;
}

async function resolveDisplayNames(
  db: Db,
  organizationId: string,
  jids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (jids.length === 0) return new Map();
  const [profiles, contactRows] = await Promise.all([
    db
      .select({
        jid: directoryProfiles.contactJid,
        name: directoryProfiles.displayName,
      })
      .from(directoryProfiles)
      .where(
        and(
          eq(directoryProfiles.organizationId, organizationId),
          inArray(directoryProfiles.contactJid, jids),
        ),
      ),
    db
      .select({ jid: contacts.jid, name: contacts.pushName })
      .from(contacts)
      .where(inArray(contacts.jid, jids)),
  ]);
  const byJid = new Map<string, string>();
  for (const row of contactRows) if (row.name) byJid.set(row.jid, row.name);
  for (const row of profiles) if (row.name) byJid.set(row.jid, row.name); // directory profile wins over raw push name
  return byJid;
}

/** Case-insensitive exact match against slug OR name — never fuzzy, same
 * rule every other target resolver in this codebase follows
 * (`resolveGroupTargetByLabel`/`resolvePersonTargetByName`). Matching on
 * name too (not just slug, unlike `resolveRoleTierBySlug`) is deliberate:
 * a person asking a natural question says "core" or "Core Member", not
 * necessarily the exact seeded slug. */
async function resolveRoleTierTarget(
  db: Db,
  organizationId: string,
  target: string,
): Promise<
  | { readonly ok: true; readonly id: string; readonly name: string }
  | { readonly ok: false; readonly reason: "not_found" | "ambiguous" }
> {
  const rows = await db
    .select({ id: roleTiers.id, slug: roleTiers.slug, name: roleTiers.name })
    .from(roleTiers)
    .where(eq(roleTiers.organizationId, organizationId));
  const needle = target.trim().toLowerCase();
  const matches = rows.filter(
    (r) => r.slug.trim().toLowerCase() === needle || r.name.trim().toLowerCase() === needle,
  );
  if (matches.length === 0) return { ok: false, reason: "not_found" };
  if (matches.length > 1) return { ok: false, reason: "ambiguous" };
  const match = matches[0];
  if (!match) return { ok: false, reason: "not_found" };
  return { ok: true, id: match.id, name: match.name };
}

export async function startRosterToolServer(
  input: RosterToolServerInput,
): Promise<RosterToolServerHandle> {
  const { db, organizationId, log } = input;
  const mcp = new McpServer({ name: ROSTER_MCP_SERVER_NAME, version: "1.0.0" });

  mcp.registerTool(
    "roster" satisfies (typeof ROSTER_TOOL_NAMES)[number],
    {
      description:
        "Answers structured questions about who belongs to a group or holds a role tier — a " +
        "member list, or just a count. Resolves `target` against this chapter's configured " +
        "groups first (exact name match), then its role tiers (exact slug or name match) — " +
        "refuses to guess if it matches neither or more than one, rather than assuming.",
      inputSchema: {
        target: z
          .string()
          .describe(
            'The group or role tier name, exactly as known in this chapter, e.g. "Main Chapter Group" or "core".',
          ),
        mode: z
          .enum(["list", "count"])
          .default("list")
          .describe('"count" for just a number, "list" for names too.'),
      },
    },
    async ({ target, mode }) => {
      if (organizationId === null) {
        return {
          content: [
            {
              type: "text",
              text: "No chapter is configured here, so there's no roster to check.",
            },
          ],
        };
      }

      const group = await resolveGroupTargetByLabel(db, organizationId, target, log);
      if (group.ok) {
        const rows = await db
          .select({ jid: groupParticipants.contactJid })
          .from(groupParticipants)
          .where(
            and(eq(groupParticipants.groupJid, group.group.jid), isNull(groupParticipants.leftAt)),
          );
        const jids = rows.map((r) => r.jid);
        log.debug({ target, memberCount: jids.length }, "roster: resolved a group target");
        if (mode === "count") {
          return {
            content: [
              {
                type: "text",
                text: `${jids.length} people are currently in "${target}".`,
              },
            ],
          };
        }
        const names = await resolveDisplayNames(db, organizationId, jids);
        const lines = jids.map((jid) => names.get(jid) ?? jid);
        return {
          content: [
            {
              type: "text",
              text:
                jids.length === 0
                  ? `"${target}" currently has no synced members.`
                  : `"${target}" — ${jids.length} people:\n${lines.map((n) => `- ${n}`).join("\n")}`,
            },
          ],
        };
      }
      if (group.reason === "ambiguous") {
        return {
          content: [
            {
              type: "text",
              text: `More than one group matches "${target}" — roster won't guess which one you meant.`,
            },
          ],
        };
      }

      const tier = await resolveRoleTierTarget(db, organizationId, target);
      if (tier.ok) {
        const rows = await db
          .select({ jid: roleGrants.contactJid })
          .from(roleGrants)
          .where(and(eq(roleGrants.roleTierId, tier.id), isNull(roleGrants.revokedAt)));
        const jids = [...new Set(rows.map((r) => r.jid))];
        log.debug({ target, holderCount: jids.length }, "roster: resolved a role-tier target");
        if (mode === "count") {
          return {
            content: [
              {
                type: "text",
                text: `${jids.length} people currently hold the "${tier.name}" role.`,
              },
            ],
          };
        }
        const names = await resolveDisplayNames(db, organizationId, jids);
        const lines = jids.map((jid) => names.get(jid) ?? jid);
        return {
          content: [
            {
              type: "text",
              text:
                jids.length === 0
                  ? `Nobody currently holds the "${tier.name}" role.`
                  : `"${tier.name}" — ${jids.length} people:\n${lines.map((n) => `- ${n}`).join("\n")}`,
            },
          ],
        };
      }
      if (tier.reason === "ambiguous") {
        return {
          content: [
            {
              type: "text",
              text: `More than one role tier matches "${target}" — roster won't guess which one you meant.`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Nothing called "${target}" matches a configured group or a role tier here — check the exact name.`,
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
    throw new Error("startRosterToolServer: failed to bind an ephemeral 127.0.0.1 port");
  }

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close(): Promise<void> {
      await transport.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
