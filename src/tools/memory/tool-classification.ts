/**
 * Unlike `tools/notion/tool-classification.ts` (real tool names verified by
 * connecting to a package this codebase doesn't control), these two names
 * are entirely self-authored (`server.ts`) — there is no vendor surface to
 * misread, so this is a plain, reviewed mapping rather than provenance-
 * tracked data.
 *
 * `whatdoyouknow` needs no confirmation — it's a read, and a low-stakes one
 * (the asker can only ever see their own record; the safety property is
 * enforced in `memory/repository.ts`, not here). `forget` IS classified
 * "write" and goes through the same confirmation gate Notion writes do
 * (ADR 0011 §5, "reusing the same mechanism the future promote/demote
 * command needs") — not because forgetting is dangerous to anyone but the
 * asker themselves, but because it's a real risk of a *different* kind: the
 * model misreading an offhand "forget it" (meaning "never mind," not "erase
 * that memory") as a literal instruction. Requiring the model to state what
 * it's about to forget and get an explicit yes catches exactly that
 * misfire, at the cost of one extra round trip for the rare genuine case.
 *
 * `share` is "write" for a stronger reason than `forget`. It is the one tool
 * here that affects somebody other than the caller, and it is the only one whose
 * effect cannot be undone: revoking a grant stops future reads but cannot
 * un-deliver what someone has already read (plan 0001, S13). The gate makes Anya
 * state the fact and the audience and get an explicit yes before any of that
 * becomes irreversible — which is exactly the "generalized write-confirmation
 * gate" ADR 0011 §5 was built for, rather than a check bolted on afterwards.
 */
export type MemoryToolClassification = "read" | "write";

// `undo_last_change` is a write, so it is gated like any other. That is
// deliberate even though it is a *corrective* action: it tombstones a row and
// resurrects another, and the model reaching for it on a vague "that's wrong"
// would quietly rewrite history. Unlike `[[retract]]` — where delay is the harm,
// because a leak stays visible while she asks — nothing gets worse in the second
// it takes to confirm an undo.
const WRITE_TOOLS = new Set(["forget", "share", "undo_last_change"]);

export function classifyMemoryTool(toolName: string): MemoryToolClassification {
  return WRITE_TOOLS.has(toolName) ? "write" : "read";
}
