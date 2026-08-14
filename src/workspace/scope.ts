/**
 * The one place a `TurnScope` becomes a default `ResourceScope` for the
 * filesystem workspace — the same problem `memory/extract.ts`'s
 * `defaultScope` already solves for a newly-extracted memory (a DM defaults
 * private, a group defaults to that group), restated here rather than
 * imported: that function returns the `memories` table's own column shape,
 * not a `ResourceScope`, and workspace has no reason to depend on `memory/`.
 *
 * This is deliberately narrow: it answers "which workspace does a bare tool
 * call, with no explicit target, reach by default" — not a general
 * `TurnScope`-to-`ResourceScope` conversion for every caller. `tools/
 * workspace/server.ts` is the only caller, and a tool call that wants a
 * *different* scope (a shared group workspace from a DM, say) names it
 * explicitly rather than relying on this.
 */
import type { ResourceScope, TurnScope } from "../scope/types.js";

export function ambientWorkspaceScope(turn: TurnScope): ResourceScope {
  return turn.kind === "dm"
    ? { kind: "private", ownerJid: turn.peerJid }
    : { kind: "group", groupJid: turn.groupJid };
}
