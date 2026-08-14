# System Architecture

**Status: this was the original pre-implementation proposal (2026-08-10); most of it is now
built.** `AGENTS.md`'s own STATUS line is the current, kept-up-to-date answer to what exists —
this file predates several later phases (Pipedream integration plan 0003, the scope/memory model
plan 0001, standing automations plan 0004) and describes some now-removed modules
(`social/publish/`, `social/listen/`, `insights/`) as still planned; see the added notes inline
where those diverge. Treat §1-3 (topology, module boundaries) as historical unless cross-checked
against `AGENTS.md`; §4's load-bearing decisions are still accurate at the principle level even
where the concrete module implementing them has changed.

All external constraints referenced here are verified in
[`research/platform-research.md`](research/platform-research.md); section numbers are cited as
`§n`.

---

## 1. What the system is

A single long-running Node process that:

- holds a WhatsApp Web session and receives group messages,
- opens a scoped Claude agent session when addressed,
- reads task state from Notion and publishes to social platforms through adapters,
- runs a clock that evaluates rules and lets Anya speak on her own initiative.

It is **not** serverless and cannot be. The WhatsApp Web connection is a persistent socket, so
one always-on process is the irreducible floor (§26).

## 2. Runtime topology

```
┌─────────────────────────────── VM (single Node process) ───────────────────────────────┐
│                                                                                        │
│   transport/          identity/            agent/                                      │
│   WhatsApp socket ──▶ JID → role ────────▶ session factory ──▶ @rocky-proxy/sdk        │
│   (zaileys)           (participants        (per-role                │                  │
│        ▲               + role table)        SessionOptions)         │                  │
│        │                                                            ▼                  │
│        │                                          ┌─────────────────────────────┐      │
│        │                                          │ MCP: Pipedream │ local tools │      │
│        │                                          └──────┬───────┴──────┬───────┘      │
│        │                                                 │              │              │
│        │                                tools/connections/ + tools/pipedream/           │
│        │                                (any third-party app via a real per-account      │
│        │                                connection — LinkedIn/X included, no             │
│        │                                dedicated social/publish/ or social/listen/)      │
│        │                                                                │              │
│   scheduler/  ◀── rules/  ◀───────────────────────────────────────────────┘             │
│   (croner tick)   (registry)                                                          │
│        │                                                                               │
│        └──▶ speak gate ──▶ transport (proactive message)                               │
│                                                                                        │
│                              db/ (drizzle) ──▶ Neon Postgres (managed)                 │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

## 3. Module boundaries

Single package to start. Each directory below is a module with an explicit public surface;
several are candidates for extraction into workspace packages later, but **not before there is
a reason** (§ nothing in the research demands it).

| Module | Owns | Must not |
|---|---|---|
| `config/` | env parsing and validation (zod), typed runtime config | read `process.env` anywhere else |
| `transport/` | WhatsApp connect/reconnect, auth-state persistence, inbound normalisation, outbound send | know about agents, rules, or social platforms |
| `identity/` | sender JID → capability set (ADR 0008: org/domain/role-tier data, not a fixed role); group participant sync | decide *whether* to act on a capability, contain business rules |
| ~~`directory/`~~ | ~~external people-directory sync (ADR 0009: Google Sheets today, port-based)~~ — **removed 2026-08-13** (plan 0003); membership/roles are chat-driven now (`tools/roles/`) | — |
| `agent/` | session construction, per-capability-set scoping, persona assembly | contain business rules |
| `tools/` | MCP server registration — external servers, or a small in-process stdio MCP server for anything without a mature external one (verified: rocky-proxy has no separate local-tool-registration API, only `mcpServers`) | call vendors directly |
| `scheduler/` | the tick, rule evaluation order, the speak gate | define individual rules |
| `rules/` | one file per rule: trigger, reason, cooldown, dedupe key | send messages directly |
| `db/` | schema, migrations, repositories | contain domain logic |
| `lib/` | logger, errors, time | depend on any module above |

**Dependency direction is one-way downward.** `rules/` may use `db/`; `lib/` depends on nothing
internal.

> **2026-08-14 — `insights/` removed.** This module (handle extraction, aggregation, sentiment
> classification, baselines over a locally cached `mentions` table) was never built and is now cut
> from the plan entirely, along with the `mentions`/`mention_handles` schema tables it existed to
> feed (both confirmed empty — nothing had written to them, since `social/listen/` was never built
> either). Live social lookups ("who mentioned us this week") now go straight through a real
> Pipedream connection's own read tools at the moment they're needed, rather than a pre-aggregated
> local cache — see `AGENTS.md`'s `src/social/listen/` note for the reasoning and the one thing that
> approach still can't do (survive a vendor outage, answer a cross-event trend question). §6 below
> describes the old `insights/`-based design and is kept only as history; it is not the current plan.

## 4. The five load-bearing decisions

These are the decisions that, if reversed, change the shape of everything else.

### 4.1 Deterministic speak gate

Proactive messages originate in `rules/`, never in the model. Each rule declares:

```
{ id, trigger, reason, cooldown, dedupeKey }
```

`scheduler/` evaluates rules, applies a global cap (~3 proactive messages/day) and per-rule
cooldown, dedupes on `(ruleId, entityId, day)`, and only then asks `agent/` to phrase the
message. Rationale and the initial rule set: §20.

The full five-layer design — lifecycle FSM, rules, budget, single `speak()` choke point, and
deployment guardrails — is in
[`../agents/architecture/lifecycle-and-guardrails.md`](../agents/architecture/lifecycle-and-guardrails.md).

Two rules need special handling from day one:
- `engagement_anomaly` stays **silent** until ≥5 prior events exist (a rolling median over
  fewer samples is noise).
- `negative_cluster` routes to an **organiser DM**, never the group.

### 4.2 Persona is a wrapper, not a transform

Design and character-file format: [`../agents/product/persona.md`](../agents/product/persona.md).

`agent/` assembles a two-layer system prompt: an operational contract (tool rules, output
shape, "copy dates, owners, IDs verbatim") plus a short voice layer. Long persona prompts
measurably erode instruction-following, so the voice layer stays small.

Operational payloads are produced by deterministic formatters. Output uses WhatsApp markup
(`*bold*`, `_italic_`), not Markdown.

### 4.3 Capability resolution, resolved before the session exists

`identity/` resolves the sender to a **capability set** — ADR 0008, superseding an earlier flat
4-role design. Fully custom role-tier names per organization mean a tier's name has no fixed
meaning; `role_tiers.capabilities` (org-configured jsonb, keyed by the fixed `CapabilityKey`
catalog) is what a `role_grants` row actually confers, unioned across every non-revoked grant a
contact holds, org-wide and domain-matching. `agent/` then constructs `SessionOptions` from that
set — `allowedTools`, `disallowedTools`, `mcpServers`, `systemPrompt`. The rocky-proxy
`PermissionHandler` is an enforcement **backstop**, not the gate: it has no notion of a requesting
human. Full design: [`../agents/architecture/permissions-and-intents.md`](../agents/architecture/permissions-and-intents.md).

### 4.4 Write path and read path never touch

- **Write**: official APIs, real chapter accounts, OAuth — now via a real Pipedream connection
  (`tools/connections/`) rather than a dedicated `social/publish/` module (removed 2026-08-14, see
  `AGENTS.md`'s note). Credentials live in Pipedream's own connect flow, never in this codebase.
- **Read**: third-party services, read-only, **no account credentials or cookies ever** — same
  Pipedream connection, a different tool.

A listening vendor disappearing must degrade to "insight unavailable" and nothing more (§21).

### 4.5 The connected task app owns tasks; Postgres owns Anya's own state

Superseded 2026-08-14: this section originally said "Notion owns tasks," and named an
event-lifecycle/rule-firing/mention-cache Postgres state that was never built and has since been
removed (see `AGENTS.md` rules 4, 5, 7). Current reality:

Postgres holds: role assignments, memories and their `scope_grants`, Pipedream connections and
their scopes, standing automations and their run history, credential metadata (not secrets). It
does **not** hold tasks — those live in whichever app is actually connected (`AGENTS.md` rule 4,
no longer hardcoded to Notion), reached live through `tools/pipedream/`.

The local mention cache this section used to require is retired (`AGENTS.md` rule 5) — it was never
wired to a writer. Live per-need lookups through a real Pipedream connection cover what's actually
been asked for; durable history surviving a vendor outage is a named, accepted gap, not a
mitigation currently in place.

## 5. Data flow: an inbound message

1. `transport/` receives a group message, normalises it, persists it.
2. Trigger gate: is Anya mentioned, or is there a command prefix? If not, **stop** (§7 of
   `AGENTS.md`; also the primary model-cost control).
3. `identity/` resolves sender → role.
4. `agent/` builds or resumes a session with that role's `SessionOptions`.
5. Model runs; tools resolve through `tools/` to Notion MCP or local adapters.
6. Reply goes back through `transport/`.

## 6. Data flow: an event insight cycle — **superseded 2026-08-14, kept as history only**

The `insights/`-based design below was never built. It is kept here for the record, not as a plan:

1. `scheduler/` fires an event-phase checkpoint (T-7d … T+7d).
2. `social/listen/` adapters fetch mentions, tagged media, and event-hashtag posts.
3. `insights/` normalises, extracts every `@handle`, classifies sentiment, writes to the cache.
4. `insights/` computes the report: tagged us / tagged someone else and who / no tags /
   sentiment split / new vs repeat attendees.
5. A rule fires; the speak gate approves; `agent/` phrases it; `transport/` sends it.

What replaces it: a live Pipedream connection's own read tools, called at the moment a question is
actually asked, rather than a pre-computed report from a local cache. That covers steps 2-4 above
for anything answerable as of right now; it does not cover anything requiring durable history across
a vendor outage or a trend spanning multiple events, which nobody has asked for yet — see
`AGENTS.md`'s `src/social/listen/` note.

**Measurement honesty:** "used the event hashtag without tagging us" is measurable. "Attendees
who posted about something else" is **not** — it cannot be enumerated on any platform. Metric
labels must reflect this (§19).

## 7. Failure modes to design for

| Failure | Required behaviour |
|---|---|
| Listening vendor dies or repricing | one adapter swap; historical data intact in cache |
| WhatsApp session invalidated | non-fatal reasons: reconnect with persisted auth state automatically. Fatal reasons (`logged-out`/`connection-replaced`/`forbidden`, or repeated `bad-session`): **logs-only**, naming the re-pair runbook — no organiser-DM alert exists for this case, since the failure *is* the WhatsApp connection (agents/workflows/whatsapp-pairing.md) |
| LinkedIn token expires (~60 days, programmatic refresh is partner-only, §17) | rule warns the organiser 7 days out |
| Notion MCP unavailable | degrade to "can't reach the doc", do not guess task state |
| Model budget exhausted | trigger gate tightens; proactive messages pause before replies do |

## 8. Decisions and open questions

**Settled** — see [`decisions/`](decisions/):

| ADR | Decision |
|---|---|
| [0001](decisions/0001-single-package.md) | Single package, not a pnpm workspace |
| [0002](decisions/0002-whatsapp-library.md) | `zaileys`, consumed only through `transport/` |
| ~~[0003](decisions/0003-hosting.md)~~ | superseded by 0004; retained as fallback |
| [0004](decisions/0004-hosting-on-borrowed-aws.md) | Third-party AWS (`ap-south-1`), VM disposable |
| ~~[0005](decisions/0005-event-lifecycle-and-human-visible-state.md)~~ | ~~Events local, keyed to Notion; state mirrored for humans~~ — schema removed 2026-08-14 |
| [0006](decisions/0006-publishing-via-vendor-shared-app.md) | Publish via the vendor's shared platform apps (Model A); X stays direct (mechanism now Pipedream) |
| [0007](decisions/0007-whatsapp-session-storage.md) | File-based WhatsApp session storage; Postgres-backed is the named revisit path |
| [0008](decisions/0008-organizations-and-role-tiers.md) | Self-deploy per organization; fully custom domains and role tiers, mapped onto a fixed capability catalog |
| ~~[0009](decisions/0009-directory-sync.md)~~ | ~~External people-directory sync (Google Sheets, port-based)~~ — superseded 2026-08-13, `directory/` removed |
| [0010](decisions/0010-vendoring-rocky-proxy.md) | `@rocky-proxy/*` vendored in full, zero dependency on the sibling rocky repo; Codex vendored but never registered |
| [0011](decisions/0011-agent-runtime-and-notion-mcp.md) | Stateless per-turn sessions; capability→tool mapping in three layers; a generalized write-confirmation gate for Notion writes (Notion-specific MCP wiring since superseded by Pipedream) |
| [0012](decisions/0012-stickers-images-and-the-mock-testing-environment.md) | Sticker sending via an enum-constrained `[[sticker:mood]]` text marker, not an MCP tool; lazy-download inbound images; a mock WhatsApp environment for real end-to-end testing with no phone |
| [0013](decisions/0013-multi-group-support-and-the-trigger-rule-pipeline.md) | `chapter_groups` replaces a single group JID; an ordered, extensible trigger-rule pipeline (mention/command, name-keyword, opt-in cheap-model relevance classifier) |
| [0014](decisions/0014-semantic-memory-search.md) | Vector embeddings for memory recall (OpenAI `text-embedding-3-small`, 512 dimensions); degrades to full-text + trigram when unset |
| [0015](decisions/0015-unified-scope-and-grants-model.md) | One visibility vocabulary (`src/scope/`) for every resource, replacing three hand-written, already-drifted copies of the same predicate |
| [0016](decisions/0016-pipedream-as-the-integration-broker.md) | Pipedream as the single third-party integration broker, replacing per-vendor MCP servers |
| [0017](decisions/0017-standing-automations.md) | Standing automations — one confirmed creation, then unattended forever; output audience fixed at creation |

*(See [`decisions/README.md`](decisions/README.md) for pending follow-ups; §3's module table and the
notes throughout this file mark what plan 0001/0003/0004 later superseded — this whole document
predates all three and is kept largely for its still-valid reasoning, not as a current build order.)*

## 9. Build order (proposed)

1. **`config/` + `db/` + `lib/`** — the floor. Built.
2. **`transport/`** — get a message in and a reply out, no agent involved. Built.
3. **Trigger gate + `identity/`** — only respond when addressed, with a capability set attached.
   Built, including organizations/domains/role tiers (ADR 0008) — added after the initial build
   when multi-organization support and per-domain grants were requested.
   - ~~**`directory/` (ADR 0009)** — built alongside... syncs people identity from an external
     directory (Google Sheets today, port-based), `pnpm sync:directory`.~~ **Removed 2026-08-13**
     (plan 0003) — membership/roles are chat-driven now (`tools/roles/`); the script doesn't exist.
4. **`agent/` + a Notion integration** — "who's doing what" works end to end. Built (ADR 0010, ADR
   0011): stateless per-turn rocky-proxy sessions on `claude`/`claude-cli` only; capability→tool
   mapping in three layers; a generalized write-confirmation gate (`pending_confirmations`) gates
   the first live MCP integration (Notion tasks, read + write — originally `tools/notion/`, a
   dedicated per-vendor server, **superseded 2026-08-13 by `tools/pipedream/`**, plan 0003, which
   now serves Notion and every other connected app through one broker). `src/index.ts`'s reply is
   now a real model turn, not the earlier temporary role-echo. Full memory recall
   (`agents/architecture/memory.md`'s provenance-tracked facts) was a known, explicitly-scoped gap
   at this point — **since built** (`src/memory/`, `tools/memory/`) — `agent/context.ts` injected
   only the sender's `directory_profiles` row at the time this was written.
   Extended (ADR 0012): sticker sending via an enum-constrained text marker, lazy-download inbound
   images, and `src/transport/mock/` + `scripts/mock-whatsapp.ts` — a real end-to-end testing
   environment (real Claude, a real third-party integration, real DB, mocked WhatsApp only) that
   produced this project's first verified real-Claude reply.
5. ~~`social/publish/` — X first (no approval gate, §17), then Upload-Post.~~
6. ~~`social/listen/` — X first again, same reason.~~ Steps 5 and 6 as originally planned are
   **removed, 2026-08-14** — see `AGENTS.md`'s note. Publishing and listening now go through a real
   Pipedream connection's own tools directly (`tools/connections/`, `tools/pipedream/`), built and
   verified live (plan 0003), not a dedicated in-house module. `insights/`, which existed only to
   aggregate `social/listen/`'s output, was removed the same day for the same reason.
7. `scheduler/` + `rules/` — proactive behaviour last, once there is data worth reporting.
8. Persona and `promptfoo` assertions throughout, not at the end.

Rationale for X first at both steps 5 and 6: it has **no approval gate of any kind** — buy
prepaid credits and post the same day (§17) — so it is the cheapest path to a working
end-to-end publish and listen loop. Instagram and LinkedIn depend on a third-party vendor
relationship being confirmed first (§8.3), which is a waiting task, not a building task.

**No Meta app review is expected to be on the critical path** (§27): posting goes through
Upload-Post's own app, and Instagram listening goes through HikerAPI rather than the official
Graph API — so neither `instagram_business_content_publish` nor Instagram Public Content Access
applies to us. The one requirement that cannot be delegated is that the chapter's Instagram must
be a **Business or Creator** account, which is a free settings change, not a review.
