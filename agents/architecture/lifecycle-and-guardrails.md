# Event Lifecycle FSM and Proactive-Message Guardrails

> **Historical, 2026-08-14 — none of this was ever built.** The `events`/`event_checkpoints`/
> `rule_firings`/`outbox` schema this design depends on (the FSM's persisted state, the rule
> dedupe ledger, the outbox) was built once, never wired to any writer, confirmed empty, and
> dropped — see `docs/decisions/0005-event-lifecycle-and-human-visible-state.md`'s own added note
> and `agents/architecture/reconciliation.md`, which describes the same removal. `src/rules/`
> does not exist; there is no `speak()` function; nothing in `src/` implements a lifecycle FSM.
> Today, proactive behavior is entirely `tools/automations/` — a human creates a standing
> automation (schedule or external event trigger) with fixed instructions and a fixed audience,
> approved once, with no lifecycle/FSM/dedupe machinery underneath it. **Kept below for the
> design reasoning** (the FSM-gates-what's-possible pattern, the speak-budget shape, "why not let
> the model decide") **in case a real rule engine is ever built** — not as a description of
> anything current.

How Anya decides she is allowed to speak. Five layers, each doing one job. Conflating any two of
them is the bug this document exists to prevent.

Background: [`../../docs/decisions/0005-event-lifecycle-and-human-visible-state.md`](../../docs/decisions/0005-event-lifecycle-and-human-visible-state.md).

## Layer 1 — Lifecycle FSM: what is *possible*

An event is a finite state machine. **A rule cannot fire in a state that does not permit it** —
not because the rule checks, but because the state does not list it. This makes whole categories
of wrong message structurally impossible rather than defended against.

```mermaid
stateDiagram-v2
    [*] --> draft
    draft --> announced: date set + published
    announced --> promoting: T-7d
    promoting --> imminent: T-1d
    imminent --> live: start time
    live --> wrapping: end time
    wrapping --> reported: T+24h report sent
    reported --> archived: T+7d
    archived --> [*]
    announced --> cancelled: cancelled
    promoting --> cancelled: cancelled
    imminent --> cancelled: cancelled
    cancelled --> [*]
```

Permitted rules per state:

| State | Rules allowed |
|---|---|
| `draft` | `owner_missing` |
| `announced` | `owner_missing`, `task_overdue` |
| `promoting` | `owner_missing`, `task_overdue`, `mention_spike` |
| `imminent` | `task_overdue`, `mention_spike`, `negative_cluster` |
| `live` | `mention_spike`, `negative_cluster` |
| `wrapping` | `early_buzz`, `negative_cluster` |
| `reported` | `engagement_anomaly` |
| `archived` | none |
| `cancelled` | none |

`token_expiring` is not event-scoped — it belongs to a separate operational rule set that runs
outside the FSM.

### Implementation

Hand-rolled transition table, not a state-machine library:

```ts
type EventState = 'draft' | 'announced' | 'promoting' | 'imminent'
               | 'live' | 'wrapping' | 'reported' | 'archived' | 'cancelled'

const TRANSITIONS: Record<EventState, Partial<Record<LifecycleEvent, EventState>>> = { ... }
const RULES_BY_STATE: Record<EventState, readonly RuleId[]> = { ... }
```

Rationale: the current state must **persist to Postgres and be inspectable in SQL**, which a plain
string union does natively. Nine states and ~12 transitions do not justify a dependency, and a
typed `Record` is exhaustively checkable by the compiler.

Keep the mermaid diagram above in sync — it is the artifact you show a non-technical organiser to
explain what Anya will and will not do.

**Escalate to `xstate`** (⭐29,994, MIT, actively maintained) only if the machine grows hierarchical
or parallel states — for example if per-platform publishing state needs to run concurrently inside
`promoting`. Its visualiser is a genuine benefit at that point; below that threshold it is weight.

## Layer 2 — Rules: what *fires*

One file per rule in `src/rules/`. Each declares:

```ts
{ id, allowedStates, trigger, reason, cooldown, dedupeKey, audience }
```

`reason` is human-readable and ships with the message. `audience` is `'group' | 'organiser-dm'`.

Two rules have non-obvious requirements:

- **`engagement_anomaly` must stay silent until ≥5 prior events exist.** A rolling median over
  fewer samples is noise, and a bot crying "engagement is down!" on event #2 is worse than silence.
- **`negative_cluster` is `audience: 'organiser-dm'`, never `'group'`.** Anya announcing "three
  people are unhappy" in a public chapter channel is how she gets muted.

## Layer 3 — Speak budget: how *often*

Not a state machine — a budget:

- global cap ~3 proactive messages/day across all events
- per-rule cooldown
- dedupe on `(ruleId, entityId, day)`, persisted
- **hard stop, not advisory.** When the budget is spent, proactive messages stop. Replies to
  humans are never budget-limited — under pressure, proactive output degrades before
  responsiveness does.

## Layer 4 — Single outbound choke point

Every proactive message passes through **one** `speak()` function. No module sends directly.

```ts
speak({ ruleId, eventId, state, reason, dedupeKey, audience, payload })
```

`speak()` is the only place that consults the FSM, the budget, the dedupe table, and the Notion
overrides. That makes the entire guardrail system testable in one unit test file and auditable in
one log stream.

**Every outbound send carries an idempotency key.** This matters most for social publishing: a
crash-retry that double-posts to LinkedIn is publicly visible and cannot be quietly undone.

## Layer 5 — Deployment guardrails

- **`ANYA_DRY_RUN=true`** — evaluate rules and log what she *would* say without sending. Run rules
  against real event data without spamming anyone. This is how the rule set gets tuned.
- **Shadow period.** For the first two weeks, force `audience: 'organiser-dm'` for every proactive
  message regardless of rule config. Promote to `'group'` only after a human has read a fortnight
  of what she wanted to say.
- **Overrides win.** `Paused` and `Suppress rule` from the Notion mirror are checked inside
  `speak()` and beat everything above.

## Why not let the model decide

The model writes the words. It never decides whether to speak. Two reasons:

1. **Cost and noise.** A model asked "should I post an update?" in a busy group either spams or
   goes silent, and each evaluation costs tokens.
2. **Prompt injection.** The WhatsApp group is a surface anyone can be added to. If group text can
   influence whether Anya posts to the chapter's public LinkedIn, then group text is a publishing
   trigger. Keeping the decision in code means a hostile message can at worst produce bad wording
   in a reply — never an unauthorised public post.
