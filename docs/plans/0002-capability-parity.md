# Plan 0002 — Capability parity ledger

- **Status:** living document. Built 2026-08-12 from OpenClaw's own `docs/concepts/features.md`,
  `docs/automation/*`, `docs/concepts/*` listing, and `docs/auth-credential-semantics.md`.
- **Purpose:** the definition of done for plan 0001 §6 Q2 — *"if I ask something of OpenClaw and of
  Anya, and OpenClaw did it but Anya couldn't, that's a problem."* This is that test, written down.

## How to read it

**Verdict** is the decision, not a status:

| | Meaning |
|---|---|
| **Have** | Anya already does it. Nothing to build. |
| **Improve** | Anya does it *and does it better*. Keep ours; do not import theirs. |
| **Take** | Their design is better or simply solved. Copy the design, not the code. |
| **Build** | Real gap. Ours to build, with the phase that closes it. |
| **Non-goal** | Deliberately not doing it, with the reason recorded. |

**Confidence** distinguishes what was read from what was only catalogued:

- ✅ verified against OpenClaw docs or Anya's source during this work
- ◐ the feature is confirmed to exist; its detail has not been read yet

---

## 1. Automation and proactivity

The area plan 0001 most under-counted. This is also where Anya's core rule 1 lives, so it is
parity-critical rather than late-stage work.

| OpenClaw | Anya today | Verdict | Phase |
|---|---|---|---|
| ✅ `at` one-shot, absolute **or relative** (`--at 30s`) | `croner` dep present, no scheduler | **Take** | Sched |
| ✅ `every` fixed interval | — | **Take** | Sched |
| ✅ `cron` 5/6-field expressions | — | **Take** | Sched |
| ✅ `on-exit` — fires when a watched command terminates | — | **Take** | Sched |
| ✅ `stream` — fires from a supervised command's output lines | — | **Non-goal** — no long-running supervised commands in a chapter bot | — |
| ✅ Session modes: `main` / `isolated` / `session:custom-id` | every turn is a fresh session (ADR 0011) | **Take** — `isolated` is what Anya already does; the other two are new | Sched |
| ✅ Payload types: agent-turn / command / script / **system event (no model call)** | — | **Take** — the no-model reminder path is the cheap one and easy to miss | Sched |
| ✅ Delivery: `announce` / `webhook` / `none` | — | **Take** (`announce` only; no inbound webhook, see §6) | Sched |
| ✅ **Heartbeat** — periodic main-session turn, default 30 min, batches monitoring checks | — | **Take** the shape, **Improve** the trigger: OpenClaw wakes the *model* to decide; rule 1 says the decision to speak is deterministic code and the model only writes words | Sched |
| ✅ **Standing intents** — event-conditioned prospective memory ("when X happens, do Y") | — | **Take** — genuinely good, and it fits the `rules/` module exactly | Rules |
| ✅ **Hooks** on lifecycle events, with 5 bundled | — | **Take** — but as internal extension points, not user-installable scripts | Later |
| ✅ **Background Tasks** — audit ledger of detached work | — | **Take** — `tools/automations/`'s `automation_runs` is this today, for standing automations; the `outbox`/`rule_firings` pair this row originally cited was removed 2026-08-14, never wired to a writer | Rules |
| ✅ **Task Flow** — durable multi-step flows, revision tracking | — | **Defer** — revisit once event lifecycle (ADR 0005) exists; overlapping concern | — |
| ✅ Documented limits: 48h agent-turn / 10min command / 900s script; 30s + 5-tool trigger gate; 16 KB state; 2000 run rows | — | **Take verbatim** — these are hard-won numbers, not worth rediscovering | Sched |
| — | **Deterministic speak-gate**: explicit trigger, reason, cooldown, dedupe key (rule 1) | **Improve** — OpenClaw has no equivalent; the model decides there | — |

## 2. Memory

| OpenClaw | Anya today | Verdict |
|---|---|---|
| ✅ Markdown files in the agent workspace, **shared per-agent** | `memories` table, per-subject | **Improve** — ours has scopes, provenance, tombstones, supersession |
| ✅ `memory_search` — hybrid semantic + keyword | full-text **+ trigram** (2026-08-12); still not semantic | **Partly taken** — see §2b |
| ◐ `active-memory` — sub-agent memory for live sessions | — | **Defer** |
| ◐ `user-model` — durable per-person preferences/profile | `directory_profiles` + `preference` memories | **Have** |
| ◐ `dreaming` — offline reflection/consolidation writing a diary | — | **Non-goal** — inferred-attribute risk; `memory.md` forbids conclusions about people |
| ◐ `memory-honcho`, `memory-qmd` — pluggable memory backends | one backend | **Non-goal** — one org, one deployment |
| — | Self-inspection (`/whatdoyouknow`) and `/forget` as absolute rights | **Improve** — no OpenClaw equivalent found |
| — | Scope model + grants (plan 0001) | **Improve** |

### 2b. Memory search — what was taken, and what is still missing

Recall was keyword-only, and end-to-end testing showed why that matters: asked *"what do you know
about my dietary preferences"*, Anya found nothing, because Postgres full-text shares no stem
between that phrasing and the stored row *"Priya is vegetarian and avoids dairy"*. Users will read
that as broken memory long before any scope rule matters.

**Done (migration 0013):** relevance is now full-text **OR** trigram word-similarity, ranked by
whichever signal is stronger. Threshold 0.5, chosen by measurement rather than taste — the typo
"vegitarian" scores 0.571, just under Postgres's 0.6 default, so the default would reject exactly
the class of miss this exists to catch.

**Measured after, against real rows — honest results, including the failures:**

| Query | Before | After |
|---|---|---|
| `avoids dairy` | ✅ | ✅ |
| `vegitarian` (one typo) | ❌ | ✅ |
| `vegetarain diet` (transposition + extra word) | ❌ | ❌ |
| `dietary preferences` | ❌ | ❌ |
| `food restrictions` | ❌ | ❌ |

So trigram buys **typo tolerance and nothing else**. The case that prompted this work still fails,
and the table above is deliberately kept in the plan rather than summarised away: it is easy to read
"hybrid search" as solved and it is not.

**What actually closes it, and why it is not done here.** Synonym matching needs embeddings and a
`vector` column. Neon has `vector 0.8.6` available (verified), so the database side is a migration.
The blocker is that **Anthropic has no embeddings API**, so this needs a new provider — and rule 11
plus "do not add a dependency without recording why" make that an ADR, not a slipped-in change.
Three options, in the order this project's own constraints favour:

1. **A local embedding model** on the VM. No vendor, no per-call cost, nothing to die (rule 7's
   Proxycurl lesson). Costs RAM on a box already sized for a WhatsApp socket.
2. **A hosted embeddings API** (Voyage, OpenAI, Cohere). Cheapest to build, adds a vendor that must
   be behind a port with a contract test.
3. **Query expansion instead of an index change** — have the cheap model rewrite "dietary
   preferences" into likely stored phrasings before searching. No new vendor at all, since the Haiku
   classifier already exists; costs a model call per recall, which is per *turn*.

Recommendation: (1), with (3) as the stopgap if RAM is tight. Either way it is a decision to take
deliberately, not a follow-up commit.

## 3. Primitives and tools

| OpenClaw | Anya today | Verdict | Phase |
|---|---|---|---|
| ✅ Browser automation | — | **Build** | 5 |
| ✅ `exec` / shell | — | **Build**, scope-sandboxed | 5 |
| ✅ Filesystem workspace | — | **Build**, per scope | 5 |
| ✅ Sandboxing profiles | capability→tool mapping, 3 layers | **Improve** — ours is per-person; theirs is per-agent | 4 |
| ✅ Web search, multiple providers (Brave, Perplexity) | — | **Build** | 5 |
| ✅ MCP client | ✅ Notion + 2 self-authored servers, **superseded 2026-08-13 by Pipedream** (`tools/pipedream/`, plan 0003, all 5 phases done — one hosted endpoint for every app, real `ToolAnnotations`, verified live) | **Have, fully** — the "extend via Composio" note below is stale: Composio was re-evaluated and rejected (platform-research.md §28.3) the day after this row was written. Remaining real gap: Pipedream isn't behind a port (rule 11) — see plan 0005 Phase 6 | 6 |
| ✅ Skills (`SKILL.md`, progressive disclosure) | — | **Take** — the loader, not the catalogue | 6 |
| ✅ ClawHub marketplace | — | **Non-goal** — 824 malicious skills of ~10,700 |
| ◐ `managed-worktrees` — git worktrees per agent | — | **Non-goal** — not a coding agent |
| ◐ `delegate-architecture` — subagent delegation | — | **Defer** |

## 4. Channels, media, interfaces

| OpenClaw | Anya today | Verdict |
|---|---|---|
| ✅ ~25 channels incl. Discord, Slack, Signal, iMessage, Matrix… | WhatsApp only | **Non-goal** — ADR 0002; the chapter lives in WhatsApp |
| ✅ Group mention-activation + DM allowlists/pairing | trigger pipeline + capability system (ADR 0013) | **Improve** |
| ✅ Images, audio, video, documents in and out | images in, stickers + attachments out (ADR 0012) | **Have** for the chapter's needs |
| ✅ **Voice-note transcription** | — | **Build** — people send voice notes in WhatsApp groups constantly |
| ✅ **Text-to-speech**, multiple providers | — | **Defer** — plausible later, not core |
| ✅ **Image / video generation** | — | **Defer** — event posters are a real chapter need, but Phase 6+ |
| ✅ Control UI / WebChat / macOS menu bar / mobile nodes | — | **Non-goal** — WhatsApp *is* the interface |
| ✅ Streaming + chunking for long responses | single reply | **Take** — chunking at least; WhatsApp has message limits |
| ◐ `typing-indicators` | `zaileys` supports it | **Have** — verify it is wired |
| ◐ `progress-drafts` — interim progress messages | — | **Take** — matters once turns get long (browser/bash) |

## 5. Session and runtime

| OpenClaw | Anya today | Verdict |
|---|---|---|
| ✅ Compaction | fresh session per turn (ADR 0011) | **Have** by construction |
| ◐ `queue` / `queue-steering` — messages arriving mid-turn | ⚠️ **unknown** — what happens when three messages land while a turn runs is not specified anywhere in our docs | **Build** — genuine gap, and it will show up in live testing |
| ◐ `retry` | per-call SDK retries | **Take** — turn-level retry policy |
| ◐ `model-failover` | boot-time provider resolution only (ADR 0010) | **Take** — mid-turn failover |
| ◐ `usage-tracking` | — | **Take** — this is the per-person cost cap flagged in plan 0001; needed before bash/browser ship |
| ◐ `session-search`, `session-pruning`, `session-attachment` | — | **Defer** |
| ✅ 35+ model providers, OAuth subscription auth | Claude via rocky-proxy, 2 providers | **Non-goal** — ADR 0010 pins Claude deliberately |

## 6. Identity, credentials, ops

| OpenClaw | Anya today | Verdict |
|---|---|---|
| ✅ Access groups = **sender allowlists** | capability catalog × tiers × domains × scopes | **Improve** — theirs answers "may you talk to it", ours answers "what may you do" |
| ✅ Credentials in per-agent SQLite, **read-through inheritance** from a default store, `oauth` non-portable by default | `NOTION_TOKEN` etc. in env | **Take** — the read-through-inheritance and portability rules are a good model for the Phase 5 broker |
| ✅ Gateway security guide, exposure runbook | — | **Take** — write the equivalent before bash/browser ship |
| ◐ `diagnostics`, `debug`, `logging`, `network` | `pino` | **Defer** |
| ◐ `maturity` — per-feature maturity labelling in docs | — | **Take** — cheap, and this repo already distinguishes built vs planned informally |
| ✅ Inbound webhooks | — | **Non-goal for now** — needs a public endpoint; the VM holds a WhatsApp socket and ADR 0004 keeps it disposable |

## 7. Where Anya is ahead

Recorded so parity work never trades these away:

1. **Per-person authority inside one shared room.** OpenClaw's own docs: one trusted operator per
   gateway, no hostile multi-tenancy, and for a shared group "bind the group to one agent."
2. **Scoped memory with provenance.** Theirs is one shared markdown store per agent.
3. **The deterministic speak-gate.** Rule 1 has no OpenClaw equivalent — there, the model decides.
4. **Self-inspection and forget as absolute rights**, independent of any capability.
5. **Write-confirmation gate** on every write-classified tool call.
6. **Capability-scoped tool surface** resolved per sender, per turn.

## 8. Edge cases for what we are actually taking, best to worst

Same treatment as plan 0001 §4. Only the rows marked **Take** or **Build** — a scenario table for
things we have already decided not to do would be theatre.

### Scheduler and proactivity (P1–P14)

| # | Scenario | Handling |
|---|---|---|
| P1 | `--at 30s` countdown fires once and deletes itself | ✅ take OpenClaw's `--keep-after-run` default (auto-delete on success) |
| P2 | A recurring job fires while the previous run is still going | **Overlap policy required** — skip, queue, or run concurrently. Default: skip, and log the skip |
| P3 | Gateway was down when a job was due | Missed-run detection on boot (their heartbeat does this). Policy per job: fire late, or drop |
| P4 | Job fires in a group Anya was removed from | Resolve the target scope at fire time, not create time → deliver nowhere, log |
| P5 | Job created by someone who has since lost the capability | Re-resolve the **creator's** capabilities at fire time; a job must not outlive its author's authority |
| P6 | Job's payload is an agent-turn with tools | Runs with the creator's capability set, not Anya's maximum — the same rule as a live turn |
| P7 | Two jobs both post a daily briefing to the same group | Dedupe key per rule (already the `rule_firings` design) |
| P8 | Job output is empty or the model errors | `announce` must not post an empty message; failure is logged, not spoken |
| P9 | DST shift moves a 2 AM daily job | Store the timezone with the job (`luxon` already in deps); never store local time alone |
| P10 | A job's cron expression has both day-of-month and day-of-week set | croner matches when **either** matches, not both — documented gotcha, worth a test |
| P11 | Someone schedules 500 jobs | Per-person cap, and it counts against usage tracking |
| P12 | **Worst case**: an injected message creates a recurring job | Job creation is write-classified → confirmation gate; and rule 1 means the *decision to speak* still isn't the model's |
| P13 | Job runs for hours (browser task) | Take their timeout numbers: 48h agent-turn, 10 min command, 900s script |
| P14 | Standing intent ("when the venue is confirmed, tell the group") never triggers | Intents need an expiry, or they accumulate forever as invisible debt |

### Primitives — bash, browser, filesystem (P15–P24)

| # | Scenario | Handling |
|---|---|---|
| P15 | Two people in a group scope use bash at once | One workspace, shared — same semantics as a shared drive, stated up front (plan 0001 S21) |
| P16 | A turn writes a file, the next turn wants it | Workspace persists per scope; that is the point of scope-as-sandbox |
| P17 | Someone runs `cat ~/.anya/config` from group bash | Credentials must not be in the sandbox at all (broker + egress injection), so there is nothing to read |
| P18 | Browser session expires mid-task | Fail the turn honestly; never prompt the model to re-enter credentials |
| P19 | Browser fetches a page containing prompt injection | Read-only summarizer subagent, then the summary to the main turn — never raw page text into a tool-capable turn |
| P20 | A bash command hangs | Timeout per P13, kill, report |
| P21 | Disk fills from workspace accumulation | Retention policy per scope, mirroring `attachments` eviction |
| P22 | A person leaves the group but their bash session is still open | Sessions key to scope, not person; membership re-resolved per turn (plan 0001 S25) |
| P23 | Someone asks Anya to `rm -rf` the workspace | Destructive → write-classified → confirmation |
| P24 | **Worst case**: bash used to exfiltrate the group's own scope to a DM | Possible by design — a scope is a trust boundary (plan 0001 §3.3). Mitigation is that cross-scope egress is what the broker meters, not that intra-scope reads are blocked |

### Voice, queue, usage (P25–P32)

| # | Scenario | Handling |
|---|---|---|
| P25 | A 12-minute voice note arrives | Cap transcription length; transcribe a prefix and say so, never silently truncate |
| P26 | Voice note in a language Anya's persona doesn't speak | Transcribe faithfully, answer in the group's language |
| P27 | Voice note contains a credential | Same secret-intake path as text (plan 0001 §4.2) — and transcription output must not be archived verbatim |
| P28 | Three messages arrive mid-turn | Queue them and process in order; do **not** start three turns. Currently unspecified — the gap this table exists to name |
| P29 | A message arrives that cancels the in-flight one ("stop") | Interrupt path, taken from their queue-steering |
| P30 | One person burns the month's budget with browser tasks | Per-person usage cap, checked **before** the turn starts, not after |
| P31 | Budget exhausted mid-turn | Finish the current turn, block the next — never leave a half-done side effect |
| P32 | **Worst case**: usage tracking itself fails | Fail closed on the primitive tier (bash/browser), fail open on read-only tools — a metering outage must not silence Anya entirely |

## 9. Ordering implied by this ledger

1. **Scope** (plan 0001 Phases 2–4) — everything else needs it.
2. **Scheduler + rules** — the largest verified gap and where rule 1 lives. Promoted ahead of
   breadth, reversing plan 0001's original ordering.
3. **Primitives** (bash, browser, filesystem, web search) + credential broker + usage tracking.
   Usage tracking is a prerequisite, not a follow-up: unmetered bash and browser access for a whole
   group is how a month's budget disappears.
4. **Breadth** — skills loader. (~~then Composio accounts~~ — superseded 2026-08-13; Pipedream
   already covers MCP-account breadth, see plan 0005 Phase 6. The remaining item here is putting
   Pipedream behind a port, not adding a second broker.)
5. **Deferred**: voice transcription, chunking, progress drafts, queue handling, model failover.
   Small, independent, and each one is a visible quality jump.
