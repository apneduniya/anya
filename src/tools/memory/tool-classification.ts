/**
 * Unlike `tools/pipedream/tool-classification.ts` (real tool names verified by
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
export type MemoryToolClassification = "read" | "write" | "immediate";

/**
 * Explicit read list, because the fallback below is `"write"`.
 *
 * It used to be the other way round — a `WRITE_TOOLS` set with everything else
 * falling through to `"read"` — and two comments elsewhere (`turn.ts`,
 * `permissions.ts`) claimed that arrangement "fails closed". It did the exact
 * opposite: an unclassified name became a read, went into `preApprovedTools`, and
 * was therefore pre-approved by the CLI with the permission handler never
 * invoked. That is precisely the hole the `permittedTools`/`preApprovedTools`
 * split was written to close, left open by the thing feeding it.
 */
const READ_TOOLS = new Set(["whatdoyouknow", "who_can_see", "who_is"]);

/**
 * Mutating, but deliberately **not** gated — the same judgement `[[retract]]`
 * makes, applied to a tool.
 *
 * `undo_last_change` reverses a replacement in the caller's **own** record and
 * touches nothing else and nobody else. Gating it gets the trade backwards: the
 * thing being undone is, by assumption, a claim the person says they never made,
 * so it sits live in their record — recallable, quotable — for as long as the
 * confirmation round trip takes. Delay is the harm, exactly as with a leaked
 * message.
 *
 * The control is visibility rather than permission: the tool reports what it put
 * back and what it removed, so a wrong undo is objectable in the next breath.
 * That is the same mechanism that makes an unannounced supersession safe, and it
 * is what an earlier version of this comment traded away for a confirmation
 * prompt that bought nothing.
 *
 * The criterion for putting something here, so this does not become a hole:
 * the action affects only the caller's own record, its harm-of-delay exceeds its
 * harm-of-mistake, and its effect is stated plainly to the person in the same
 * turn. `forget` fails the second test (nothing gets worse while she asks) and
 * `share` fails the first (it affects other people), so both stay gated.
 */
const IMMEDIATE_TOOLS = new Set(["undo_last_change"]);

export function classifyMemoryTool(toolName: string): MemoryToolClassification {
  if (IMMEDIATE_TOOLS.has(toolName)) return "immediate";
  return READ_TOOLS.has(toolName) ? "read" : "write";
}
