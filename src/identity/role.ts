/**
 * Role resolution: sender JID → role (docs/architecture.md §3, §5 step 3).
 * Makes no capability decision — it only answers "what role is this
 * message's sender," never "what may they do." That's `agent/`'s job.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { contacts } from "../db/schema.js";
import type { Jid } from "../transport/types.js";
import type { Role } from "./types.js";

export interface RoleContext {
  readonly isGroupMessage: boolean;
  /** Is this message from the one WhatsApp group Anya is configured for? */
  readonly isFromConfiguredGroup: boolean;
  /** Is this a DM from the pre-configured organiser JID (config.whatsapp.organiserDmJid)? */
  readonly isFromOrganiserDm: boolean;
  /** From `getContactRole` — `null` only if no contacts row exists yet, which
   * should not happen post-persistence (transport/repository.ts upserts one
   * for every sender before the message is ever handed to identity/). */
  readonly contactRole: Role | null;
}

/**
 * Pure. Two rules, in priority order:
 *
 * 1. The pre-configured organiser DM is always trusted as "organiser" — that
 *    trust comes from config, not from dynamic sync, so it short-circuits
 *    everything else.
 * 2. Otherwise, only messages from within the tracked chapter group carry a
 *    role at all. `contacts.role` is authoritative once set above the
 *    default (src/db/schema.ts's header comment on `contacts`) — this
 *    function only reads it, never computes a role from `waAdmin` directly;
 *    that promotion already happened, if it was going to, in `sync.ts`.
 *
 * Anything else — a DM from someone who isn't the organiser, or a message
 * from any group other than the configured one — resolves to `"unknown"`:
 * Anya has no established relationship with that chat yet
 * (agents/architecture/permissions-and-intents.md's role table).
 */
export function resolveRole(ctx: RoleContext): Role {
  if (ctx.isFromOrganiserDm) return "organiser";
  if (ctx.isGroupMessage && ctx.isFromConfiguredGroup)
    return ctx.contactRole ?? "member";
  return "unknown";
}

export async function getContactRole(db: Db, jid: Jid): Promise<Role | null> {
  const row = await db.query.contacts.findFirst({
    where: eq(contacts.jid, jid),
    columns: { role: true },
  });
  return row?.role ?? null;
}
