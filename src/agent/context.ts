/**
 * Assembles the per-turn context block injected ahead of the human's
 * message — the mechanism `agents/architecture/integrations.md` calls a
 * Provider: contextual data injected before the model decides anything,
 * without a tool call.
 *
 * **Scope of this pass**: `directory_profiles` lookup only. Full memory
 * recall (`agents/architecture/memory.md`'s recall path — provenance-tracked
 * facts, scope-filtered by the asker's permissions) is NOT implemented here.
 * `src/memory/` doesn't exist yet; this is a known, explicitly-scoped gap for
 * a later phase, not a silent omission — `runTurn` works correctly without
 * it today, just without conversational memory beyond what
 * `directory_profiles` already carries.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { directoryProfiles } from "../db/schema.js";
import type { Jid } from "../transport/types.js";

export interface TurnContext {
  /** `null` when the sender has no directory profile at all — a general
   * member the sheet never listed, or an org that hasn't synced one yet.
   * Not an error case (directory-sync.md case 12). */
  readonly directoryProfileBlock: string | null;
}

/**
 * `organizationId: null` covers the organiser-DM bypass running before any
 * organization has been seeded (`identity/access.ts`'s `resolveAccess`
 * grants every capability to that DM unconditionally, precisely so the
 * person setting things up is never locked out — this must keep working the
 * same way here): there is nothing to look up yet, which is a normal state
 * (directory-sync.md case 12), not an error.
 */
export async function assembleContext(
  db: Db,
  organizationId: string | null,
  senderJid: Jid,
): Promise<TurnContext> {
  if (organizationId === null) return { directoryProfileBlock: null };

  const profile = await db.query.directoryProfiles.findFirst({
    where: and(
      eq(directoryProfiles.organizationId, organizationId),
      eq(directoryProfiles.contactJid, senderJid),
    ),
  });

  if (!profile) return { directoryProfileBlock: null };

  const lines = [
    `Name: ${profile.displayName ?? "(unknown)"}`,
    profile.bio ? `Bio: ${profile.bio}` : null,
    profile.domainRaw ? `Domain: ${profile.domainRaw}` : null,
    profile.roleRaw ? `Role: ${profile.roleRaw}` : null,
  ].filter((line): line is string => line !== null);

  return {
    directoryProfileBlock: `[About the person you're talking to, from the directory — use it, never contradict it, never invent beyond it]\n${lines.join("\n")}`,
  };
}

/** The final prompt text sent to the model: context block (if any) ahead of
 * the human's actual message, never merged into one opaque string the model
 * can't distinguish provenance within. */
export function buildTurnPrompt(
  context: TurnContext,
  messageText: string,
): string {
  return context.directoryProfileBlock
    ? `${context.directoryProfileBlock}\n\n${messageText}`
    : messageText;
}
