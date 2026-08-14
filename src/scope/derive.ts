/**
 * `deriveTurnScope` — the single place a turn's scope is decided.
 *
 * The whole point of ADR 0013 having put group identity in `chapter_groups`,
 * keyed by JID, is that **the chat a message arrived in already is its
 * scope**. Nothing new has to be captured at the transport layer and nothing
 * is ever inferred from message text: a sender cannot talk their way into a
 * different scope, because the scope is decided before the model sees
 * anything (rule 9's posture, applied to visibility rather than tools).
 *
 * Takes a plain set of configured group JIDs rather than
 * `identity/groups.ts`'s `ChapterGroup` map on purpose — `scope/` sits below
 * `identity/` in the dependency direction (AGENTS.md, "dependency direction
 * is one-way downward"), so it must not import from it. The caller, which
 * already holds the map, passes the keys.
 */
import type { Jid } from "../transport/types.js";
import type { TurnScope } from "./types.js";

export interface DeriveTurnScopeInput {
  /** `messages.chatId` — the group JID for a group, the peer's JID for a DM. */
  readonly chatId: string;
  readonly isGroup: boolean;
  /** Every group with a `chapter_groups` row for this organization. */
  readonly configuredGroupJids: ReadonlySet<string>;
}

/**
 * An unconfigured group still gets a real, distinct `group` scope rather
 * than being collapsed into one shared "unknown" bucket. Two groups Anya has
 * been added to but which nobody has configured must not be able to see each
 * other's state — that would reintroduce finding D1 through the back door,
 * just for a different set of groups. `configured: false` records that
 * nothing scoped here belongs to the organization yet.
 */
export function deriveTurnScope(input: DeriveTurnScopeInput): TurnScope {
  if (input.isGroup) {
    return {
      kind: "group",
      groupJid: input.chatId as Jid,
      configured: input.configuredGroupJids.has(input.chatId),
    };
  }
  return { kind: "dm", peerJid: input.chatId as Jid };
}
