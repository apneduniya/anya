/**
 * The self-authored MCP server behind chat-driven role management (plan
 * 0001 §6b) and member onboarding (plan 0003, replacing `directory/`'s
 * Google Sheets sync with something Anya does herself from chat).
 *
 * `callerJid` and `organizationId` are closed over at construction time from
 * the actual turn, never accepted as tool arguments — the same absolute
 * rule `tools/memory/server.ts` follows and for the identical reason: a
 * model that could pass either could act with a different person's
 * authority no matter what the conversation claims (plan 0001, R19).
 *
 * **What this does not do, on purpose.** Only *granting* and *revoking* an
 * existing role tier is implemented — plan 0001's R23–R32 (creating a new
 * tier, re-ranking one) is a materially riskier feature, since a tier
 * *creation* mints capabilities rather than assigning an existing, reviewed
 * set, and it is deferred rather than folded in here. `scripts/
 * seed-organization.ts` remains the only way to define a tier's own
 * capability set.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Db } from "../../db/index.js";
import { resolveCapabilities } from "../../identity/capabilities.js";
import {
  canAssignRank,
  loadBestRankForDomain,
} from "../../identity/role-authority.js";
import {
  bulkGrantRole,
  bulkRevokeRole,
  listCurrentGroupMembers,
  resolveDomainBySlug,
  resolveGroupTargetByLabel,
  resolvePersonTargetByName,
  resolveRoleTierBySlug,
  upsertMemberProfile,
} from "../../identity/roles-repository.js";
import { normalisePhone } from "../../lib/phone.js";
import type { Logger } from "../../lib/logger.js";
import type { Jid } from "../../transport/types.js";

export const ROLES_MCP_SERVER_NAME = "roles";

export const ROLES_TOOL_NAMES = [
  "grant_role",
  "revoke_role",
  "add_or_update_member",
] as const;

export interface RolesToolServerInput {
  readonly db: Db;
  readonly callerJid: Jid;
  readonly organizationId: string;
  /** Same posture `directory/`'s now-removed sync used, kept because a raw
   * phone number typed in chat needs the identical deterministic
   * normalisation `lib/phone.ts` provides — ADR 0009 keeps phone parsing
   * away from the model on purpose, which is exactly why this file survived
   * the sync pipeline's removal (plan 0003) while the rest of `directory/`
   * did not. */
  readonly defaultCountry: string;
  readonly log: Logger;
  /** Is `callerJid` one of `config.whatsapp.creatorJids`? Real, elevated
   * authority — skips both the `manage_roles` capability check and the rank
   * check in `checkAuthority` below entirely. Both genuinely need skipping,
   * not just the rank check: `checkAuthority`'s capability check re-derives
   * from this JID's own `role_grants` rows, which neither the organiser DM
   * nor a creator has any of, so it fails that check too, before rank is
   * ever considered — `identity/access.ts`'s config-based bypass grants the
   * capability for the *turn* as a whole, but `checkAuthority` never
   * consults that resolved set. This is the concrete mechanism that lets a
   * creator mint the very first role tier in an organization, which nothing
   * else in this codebase can currently do through chat. */
  readonly callerIsCreator: boolean;
}

const targetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("group"),
    label: z
      .string()
      .describe(
        "The group's name, exactly as it is known in this chapter — every current member of it is the target.",
      ),
  }),
  z.object({
    kind: z.literal("person"),
    name: z
      .string()
      .describe("The person's name, as it appears in the directory."),
    domain: z
      .string()
      .optional()
      .describe(
        "Which domain this grant applies to, if any — omit for an org-wide grant.",
      ),
  }),
]);

/**
 * Resolves the target, the domain the action is actually aimed at, and
 * re-checks authority against *that* domain — plan 0001's R10, the rule this
 * whole module exists to enforce: a capability resolved for the chat's own
 * domain says nothing about a target the action names explicitly.
 */
async function resolveTargetAndAuthority(
  db: Db,
  organizationId: string,
  callerJid: Jid,
  target: z.infer<typeof targetSchema>,
): Promise<
  | {
      readonly ok: true;
      readonly contactJids: readonly Jid[];
      readonly domainId: string | null;
      readonly domainLabel: string | null;
    }
  | { readonly ok: false; readonly message: string }
> {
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
            : `I couldn't find a group called "${target.label}", so nothing was changed.`,
      };
    }
    const contactJids = await listCurrentGroupMembers(db, resolved.group.jid);
    return {
      ok: true,
      contactJids,
      domainId: resolved.group.domainId,
      domainLabel: resolved.group.domainId ? target.label : null,
    };
  }

  const resolvedPerson = await resolvePersonTargetByName(
    db,
    organizationId,
    target.name,
  );
  if (!resolvedPerson.ok) {
    return {
      ok: false,
      message:
        resolvedPerson.reason === "ambiguous"
          ? `More than one person matches "${target.name}" — I won't guess which one you meant.`
          : `I couldn't find anyone called "${target.name}" in the directory, so nothing was changed.`,
    };
  }

  let domainId: string | null = null;
  if (target.domain) {
    domainId = await resolveDomainBySlug(db, organizationId, target.domain);
    if (domainId === null) {
      return {
        ok: false,
        message: `I don't recognise a domain called "${target.domain}", so nothing was changed.`,
      };
    }
  }

  return {
    ok: true,
    contactJids: [resolvedPerson.contactJid],
    domainId,
    domainLabel: target.domain ?? null,
  };
}

async function checkAuthority(
  db: Db,
  organizationId: string,
  callerJid: Jid,
  targetDomainId: string | null,
  targetTierRank: number,
  callerIsCreator: boolean,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly message: string }
> {
  // A creator's authority is unconditional — no capability check, no rank
  // check. Both are genuinely needed, not just the rank check: the
  // `resolveCapabilities` call just below re-derives strictly from this
  // JID's own `role_grants` rows, with no knowledge of `identity/access.ts`'s
  // config-based organiser-DM/creator bypass — so the organiser DM, which
  // also holds zero `role_grants` rows of its own, fails *this* capability
  // check too, not only the rank check further down (this corrects this PR's
  // own ADR/AGENTS.md text, which describe only the rank check as the
  // organiser DM's blocker — verified by tracing this function directly: the
  // capability check returns first for a zero-grants JID, since it runs
  // before the rank check ever does). A creator needs both skipped to assign
  // the very first role tier in a fresh organization; this is the one
  // deliberate bypass of both checks below.
  if (callerIsCreator) return { ok: true };

  const capabilities = await resolveCapabilities(
    db,
    organizationId,
    callerJid,
    targetDomainId ?? undefined,
  );
  if (!capabilities.has("manage_roles")) {
    return {
      ok: false,
      message:
        "You don't have permission to manage roles for that target, so nothing was changed.",
    };
  }
  const actorRank = await loadBestRankForDomain(
    db,
    organizationId,
    callerJid,
    targetDomainId,
  );
  if (!canAssignRank(actorRank, targetTierRank)) {
    return {
      ok: false,
      message:
        "That role sits at or above your own rank, so you can't assign it — only someone senior to it can.",
    };
  }
  return { ok: true };
}

export async function startRolesToolServer(
  input: RolesToolServerInput,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const { db, callerJid, organizationId, log, callerIsCreator } = input;
  const mcp = new McpServer({ name: ROLES_MCP_SERVER_NAME, version: "1.0.0" });

  mcp.registerTool(
    "grant_role" satisfies (typeof ROLES_TOOL_NAMES)[number],
    {
      description:
        "Grants an existing role tier to everyone currently in a named group, or to one named " +
        "person. Never creates a new tier — only assigns one that already exists. A bulk grant " +
        "never demotes anyone: if someone already holds a higher tier, they simply keep it " +
        "alongside the new one.",
      inputSchema: {
        roleSlug: z
          .string()
          .describe('The role\'s slug, e.g. "core" or "domain_lead".'),
        target: targetSchema,
        reason: z
          .string()
          .describe("A short note on why this is being granted."),
      },
    },
    async ({ roleSlug, target, reason }) => {
      const tier = await resolveRoleTierBySlug(db, organizationId, roleSlug);
      if (!tier) {
        return {
          content: [
            {
              type: "text",
              text: `I don't recognise a role called "${roleSlug}", so nothing was changed.`,
            },
          ],
        };
      }

      const resolved = await resolveTargetAndAuthority(
        db,
        organizationId,
        callerJid,
        target,
      );
      if (!resolved.ok) {
        return { content: [{ type: "text", text: resolved.message }] };
      }

      const authority = await checkAuthority(
        db,
        organizationId,
        callerJid,
        resolved.domainId,
        tier.rank,
        callerIsCreator,
      );
      if (!authority.ok) {
        return { content: [{ type: "text", text: authority.message }] };
      }

      if (resolved.contactJids.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "That group has nobody in it right now, so nothing was changed.",
            },
          ],
        };
      }

      const scopeNote =
        target.kind === "group"
          ? resolved.domainId
            ? ` (scoped to that group's domain)`
            : " (org-wide, since that group isn't tagged to one domain)"
          : resolved.domainId
            ? ` (scoped to ${resolved.domainLabel})`
            : " (org-wide)";

      const result = await bulkGrantRole(db, () => new Date(), {
        organizationId,
        contactJids: resolved.contactJids,
        roleTierId: tier.id,
        domainId: resolved.domainId,
        grantedBy: callerJid,
        reason,
      });

      log.info(
        {
          senderJid: callerJid,
          roleTierId: tier.id,
          domainId: resolved.domainId,
          targetKind: target.kind,
          targetCount: resolved.contactJids.length,
          granted: result.granted,
          alreadyHeld: result.alreadyHeld,
        },
        "roles: grant_role applied",
      );

      const text =
        target.kind === "group"
          ? `Done — granted "${roleSlug}" to ${result.granted} member(s)${scopeNote}${
              result.alreadyHeld > 0
                ? `; ${result.alreadyHeld} already had it`
                : ""
            }.`
          : result.granted > 0
            ? `Done — granted "${roleSlug}" to ${target.name}${scopeNote}.`
            : `${target.name} already holds "${roleSlug}"${scopeNote}, so nothing changed.`;
      return { content: [{ type: "text", text }] };
    },
  );

  mcp.registerTool(
    "revoke_role" satisfies (typeof ROLES_TOOL_NAMES)[number],
    {
      description:
        "Revokes an existing role tier from everyone currently in a named group, or from one " +
        "named person. Never touches a role that came from the directory sync — only a role " +
        "granted through chat.",
      inputSchema: {
        roleSlug: z.string().describe('The role\'s slug, e.g. "core".'),
        target: targetSchema,
      },
    },
    async ({ roleSlug, target }) => {
      const tier = await resolveRoleTierBySlug(db, organizationId, roleSlug);
      if (!tier) {
        return {
          content: [
            {
              type: "text",
              text: `I don't recognise a role called "${roleSlug}", so nothing was changed.`,
            },
          ],
        };
      }

      const resolved = await resolveTargetAndAuthority(
        db,
        organizationId,
        callerJid,
        target,
      );
      if (!resolved.ok) {
        return { content: [{ type: "text", text: resolved.message }] };
      }

      const authority = await checkAuthority(
        db,
        organizationId,
        callerJid,
        resolved.domainId,
        tier.rank,
        callerIsCreator,
      );
      if (!authority.ok) {
        return { content: [{ type: "text", text: authority.message }] };
      }

      const revoked = await bulkRevokeRole(db, () => new Date(), {
        organizationId,
        contactJids: resolved.contactJids,
        roleTierId: tier.id,
      });

      log.info(
        {
          senderJid: callerJid,
          roleTierId: tier.id,
          targetKind: target.kind,
          targetCount: resolved.contactJids.length,
          revoked,
        },
        "roles: revoke_role applied",
      );

      const text =
        revoked === 0
          ? `Nobody in that target currently holds "${roleSlug}" through a chat-granted role, so nothing was changed.`
          : `Done — revoked "${roleSlug}" from ${revoked} ${
              revoked === 1 ? "person" : "people"
            }.`;
      return { content: [{ type: "text", text }] };
    },
  );

  mcp.registerTool(
    "add_or_update_member" satisfies (typeof ROLES_TOOL_NAMES)[number],
    {
      description:
        "Adds a chapter member to the directory, or updates their name/domain if they're already " +
        "in it. This is what makes 'share with <name>' and 'who can see this' resolve a person by " +
        "name — someone not in the directory can't be addressed by name yet. Does not touch role " +
        "tiers; grant one separately if needed.",
      inputSchema: {
        phone: z
          .string()
          .describe(
            "Their phone number, in any reasonable format — it will be normalised.",
          ),
        name: z.string().describe("Their display name."),
        domain: z
          .string()
          .optional()
          .describe("Which domain they belong to, if any."),
      },
    },
    async ({ phone, name, domain }) => {
      const normalised = normalisePhone(phone, input.defaultCountry);
      if (!normalised) {
        return {
          content: [
            {
              type: "text",
              text: `"${phone}" doesn't look like a valid phone number, so nothing was changed.`,
            },
          ],
        };
      }

      let domainId: string | null = null;
      if (domain) {
        domainId = await resolveDomainBySlug(db, organizationId, domain);
        if (domainId === null) {
          return {
            content: [
              {
                type: "text",
                text: `I don't recognise a domain called "${domain}", so nothing was changed.`,
              },
            ],
          };
        }
      }

      // WhatsApp JIDs are `<e164 digits>@s.whatsapp.net` — the same shape
      // `directory/`'s now-removed sync always assumed, since a JID has no
      // separate "phone number" representation to convert from.
      const contactJid =
        `${normalised.e164.replace("+", "")}@s.whatsapp.net` as Jid;

      await upsertMemberProfile(db, {
        organizationId,
        contactJid,
        displayName: name,
        domainId,
      });

      log.info(
        { senderJid: callerJid, domainId },
        "roles: add_or_update_member upserted a directory profile",
      );

      return {
        content: [
          {
            type: "text",
            text: `Done — ${name} is in the directory now${
              domain ? ` (${domain})` : ""
            }.`,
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
    throw new Error(
      "startRolesToolServer: failed to bind an ephemeral 127.0.0.1 port",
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
