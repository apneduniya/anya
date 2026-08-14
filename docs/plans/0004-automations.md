# Plan 0004 — Standing automations: preprocessing, processing, post-processing

**Formalized as [ADR 0017](../decisions/0017-standing-automations.md), 2026-08-14** — the concise
decision record; this plan remains the full research and edge-case trail behind it.

**Status:** ✅ built and verified live, 2026-08-14 (via `pnpm mock:whatsapp`, a real `create_automation`
confirmation, a real scheduler tick, a real Claude turn, and a real `scope_grants` row inspected
directly in Postgres). `post_to_group` added the same day (§3, §5) — a fixed-destination tool
letting a firing post directly into one group chat, closing the one gap that kept automations from
fully replacing `rules/`'s hardcoded proactive-reminder use case.

---

## 1. The operator's model

Given verbatim, 2026-08-14, and the shape everything below implements:

> "we have preprocessing, processing, and post-processing. In the preprocessing, that can be
> invoked via a schedule, custom time, or triggers... In the [] processing, I write the prompts,
> provide MCPs, and provide the skills... [in] the post-processing I just say: create a doc from
> that mail... make sure the scope of it should be set for the four groups... even though no one
> has access to my mail, they can actually view the content out there, necessarily knowing how much
> I want them to know."

And the one non-negotiable, resolved before any code was written:

> "automation should run by its own otherwise it makes no sense to call it automated."

That single sentence is what makes this a materially different feature from every other write
action in this codebase. Every other write asks a human, once, in the moment. This asks a human
once, **at creation**, and then never again — `db/schema.ts`'s `automations` table header comment
states the two things that stay fixed at that one moment (`instructions`, `share_targets`) and
why they have to.

## 2. Research — what other products actually do, verified rather than assumed

**OpenClaw** (`docs.openclaw.ai/automation`, `/tools/skills`, live-fetched 2026-08-14): real trigger
taxonomy (cron, one-shot `--at`, inbound webhook, a 30-minute heartbeat, lifecycle event hooks) — a
genuinely richer vocabulary than this codebase had, and worth the `automation_trigger_kind` split
existing. But its own docs say plainly: **no documented approval gate** ("standing orders" grant
*"permanent operating authority"*, unattended, forever) and **no independent output-scoping** —
nothing lets an automation's output carry a different visibility than its trigger's source. Those
are the two properties this whole plan exists to have; OpenClaw doesn't, so there was nothing to
borrow on the two things that matter most.

**Pipedream Workflows** (its official `@pipedream/sdk`, inspected directly — not blog claims): the
shipped `Workflows` client exposes exactly `invoke`/`invokeForExternalUser` — trigger an
already-built workflow, nothing that creates or edits one. Empirically confirmed: `GET /v1/workflows`
404'd against both the Connect client-credentials token and the `pd` CLI's own personal API key,
consistent with Pipedream's own docs ("User API keys are only supported for a limited number of
endpoints. You should use OAuth instead."). **Conclusion: Anya cannot author a new automation's
*logic* from a description today.** What's real: a human builds a workflow once in Pipedream's
visual editor (e.g. watching a Gmail inbox), and its last step does a plain `pg` insert into
`automation_events` — no inbound HTTP needed on Anya's side at all (confirmed separately: zero
inbound listeners exist anywhere in this deployment, by deliberate design —
`docs/plans/0002-capability-parity.md`'s own "non-goal for now").

**n8n, Zapier, Composio** (live-researched 2026-08-14): three converging, more mature patterns worth
naming even though none were adopted wholesale —
- n8n: per-tool-call Wait-node approval with a timeout fallback (auto-approve/reject after N hours).
- Zapier: scoped per-app permissions, which validates this codebase's connection-scope model
  independently — its own account-owner/admin override on shared agents was **not** adopted here;
  see §5 and `tools/connections/server.ts`'s header note on the operator's opposite decision.
- **Composio's "policy-based triggers"** is the most relevant idea not built here: *"the agent
  proceeds automatically unless a policy trigger fires — low confidence, sensitive data detection,
  unusual parameter values, a high risk score."* That's a real middle ground between "ask every
  time" and "trust forever after one approval," and it's the most natural **v2** extension of this
  feature — see §5.

## 3. Architecture — where each stage actually lives

| Stage | What it is | Where it lives |
|---|---|---|
| Preprocessing | Detecting the trigger is due | `src/scheduler/tick.ts` (schedule, self-contained, `croner`) or an external writer into `automation_events` (event — a human-built Pipedream workflow, or anything else that can `INSERT`) |
| Processing | A real agent turn: fixed instructions + trigger payload as untrusted data + one or two tools | `src/agent/automation-turn.ts` |
| Post-processing | Setting the output's audience (`create_document`) or destination (`post_to_group`) | Deterministic `insertGrant` calls applied to `automations.share_targets`; a fixed `automations.postTarget` group JID — neither is a tool the model can call itself |

**The one design decision this plan is really about:** processing never runs inside Pipedream (or
any third party). A real chat turn's full tool surface is not mounted — `tools/automations/
output-server.ts` exposes only `create_document` (always) and `post_to_group` (only when
`automations.postTarget` was set at creation), and the memory server's own `share` tool is
deliberately absent from an automation turn's session. That is the entire mechanism behind "even
though no one has access to my mail, they can view exactly what I decided they should" — the model
writes content; it has no path through which it could widen who sees it or where it gets posted, no
matter what the trigger payload (an email, an injected instruction) says. `post_to_group`'s
destination is closed over at server construction, never a tool argument, for the identical reason.

Both tools are classified `"immediate"` (`tools/automations/tool-classification.ts`) — the same
fail-safe-but-ungated tier `tools/memory/`'s own writes use for the identical reason: nobody is
present to ask, and the automation's creation was the approval. `create_automation`/
`revoke_automation` stay `"write"`, gated by the ordinary confirmation flow — the one and only
human checkpoint in the whole feature.

**Why `post_to_group` was added, 2026-08-14:** without it, an automation could only ever create a
private document and share it — it had no way to actually speak up in a live group chat on its own,
which is Anya's own stated purpose ("reports post-event insight back to the group — proactively,
not only when asked," `AGENTS.md`'s own project overview). This was the one identified gap between
"automations exist" and "automations can replace `rules/`'s hardcoded proactive-reminder use case."
Same safety shape as everything else here: the destination is approved once, at creation
(`create_automation`'s `postTo` argument, resolved and attenuation-checked the same way `shareWith`
already is), and a firing can never redirect it.

## 4. Best case → worst case (the email → doc → 4-groups example)

| Case | What happens |
|---|---|
| Best | Trigger fires, `create_document` writes one memory, `insertGrant` applies exactly the pre-approved targets, the owner gets a plain notice, nobody who lacked access to the source ever sees more than the doc |
| Good | The model has no tool to actually check what it was asked to check (verified live, §6) and says so honestly rather than fabricating content — exactly what happened in the real walkthrough |
| Bad | A malicious/spoofed trigger payload tries to get the model to claim wider sharing — has zero effect, since sharing is never derived from model output (verified live, §6, "never grants a group outside the pre-approved targets") |
| Worst | The automation's own `share_targets` were mis-approved at creation (a human error, not a runtime one) — the one gate that has to hold, since nothing downstream re-checks it |

## 5. What's deliberately not built

- **Composio-style policy interruption** (§2) — an automation that's mostly autonomous but pauses
  itself on an anomaly (new/unexpected target, low-confidence content). Real, well-validated
  industry pattern; not built because the operator's explicit instruction was unconditional
  autonomy, and adding a policy layer unasked would be scope creep on a decision that was already
  made deliberately.
- **No admin override for automations, and none for connections either.** A `manage_connections`
  admin override for connections existed briefly (2026-08-13) and was removed the next day —
  operator decision, 2026-08-14: "everyone handles their own connections, no one can revoke it
  except them (not even org or creator)." The same rule extends to automations by the identical
  reasoning: `revoke_automation` stays self-service only (`repository.ts`'s own doc comment already
  said this), and no `manage_automations` equivalent is planned.
- **Programmatic Pipedream workflow authoring** — verified not currently possible (§2). The actual
  "watch my inbox" half of an event-triggered automation is a one-time manual step a human takes in
  Pipedream's own UI; this plan only owns what happens once that workflow's last step writes to
  `automation_events`.

## 6. Verification

Live, end to end, via `pnpm mock:whatsapp`'s new `:tick` command (fires a scheduler pass on demand
rather than waiting for the real 60-second interval):

1. `create_automation` correctly *refused* an impractical ask (every-minute cadence, 1,440 notes/day)
   before ever calling the tool — the tool description's own instruction working as intended, not
   scripted.
2. Confirmed once (write-classified gate), created for real — verified directly in `automations`.
3. `:tick` fired it for real — a real Claude turn ran with only `create_document` mounted, had no
   tool to check the task board or chat history, and said so honestly rather than inventing content
   (verified in the memory's own text).
4. The resulting memory: `scope: "private"`, `authoredByJid` the synthetic Anya contact, correctly
   traced to a synthetic trigger `messages` row.
5. Exactly one `scope_grants` row, `subjectKind: "group"`, matching the automation's own
   pre-approved target — inspected directly in Postgres, not inferred from a reply.
6. `tick.live.test.ts` additionally proves the property no single manual walkthrough can: a firing
   whose content *mentions* a different group produces **zero** grant toward that group — sharing
   only ever reflects `automations.share_targets`, never the model's own output.

Also verified: `pnpm typecheck`, `pnpm lint`, full `pnpm test` (373 passed), and a full
`pnpm test:live` run (212 passed, 1 skipped, no regressions).
