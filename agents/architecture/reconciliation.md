# Reconciliation: Postgres ↔ Notion, End to End

> **Historical, 2026-08-14.** The schema this page's 14 cases were written against
> (`events`/`event_checkpoints`/`rule_firings`/`outbox`) was removed — never wired to any writer,
> confirmed empty before dropping. Superseded by live per-need lookups through whichever
> task-tracking app is actually connected (`AGENTS.md` rule 4 — no longer hardcoded to Notion
> either) plus standing automations (`tools/automations/`) for anything proactive. Kept below for
> the *shape* of the two-way-sync problem, which is real and well-argued, not as a description of
> anything this codebase currently builds or plans to.

ADR [0005](../../docs/decisions/0005-event-lifecycle-and-human-visible-state.md) splits state
between Postgres (authoritative machine state) and Notion (human truth + a status mirror + a fixed
override vocabulary). This page enumerates every case that split produces, best to worst, and the
mature-system pattern that handles each.

## The model to copy: a Kubernetes-style controller

Two-way sync between two writable systems is a hard problem people get wrong by treating it as
messaging. The pattern that works is the **reconciler / controller loop**:

| Kubernetes | Anya |
|---|---|
| `spec` — desired state, human-written | Notion: event fields + override fields |
| `status` — observed state, controller-written only | Notion "Event Ops" mirror fields |
| controller loop converges spec → reality | `reconcile()` every 5-10 min |
| level-triggered | **level-triggered** |

Two properties come from this and both are load-bearing:

1. **Level-triggered, not edge-triggered.** `reconcile()` reads the *current* desired state and
   makes reality match. It never processes a queue of changes. A missed poll, a crash, or a restart
   costs nothing — the next pass converges. Edge-triggered sync loses events and cannot self-heal.
2. **`reconcile()` is idempotent.** Running it twice back-to-back must produce the same result as
   running it once. Every case below is graded against that.

Reconcile is **not** the tick. Rules evaluate against local state every minute; reconcile touches
Notion every 5-10 minutes (Notion's API averages ~3 req/s, research §19 context).

## Case analysis, best to worst

### 1. Clean pass — nothing changed
Read Notion, diff against Postgres, no writes needed except refreshing the mirror.
**Handling:** overwrite mirror status fields wholesale; never merge. Cheap, and it means the mirror
is strictly derived and cannot drift.

### 2. Human edits a normal field (venue, description)
Not machine state; Anya just re-reads it.
**Handling:** last-write-wins, Notion wins. Anya never writes these fields.

### 3. Human sets an override (`Paused`, `Suppress rule`)
The intended control path.
**Handling:** `speak()` reads overrides on every call, not only at reconcile. An override set 30
seconds ago must be honoured before reconcile next runs, or "Paused" is a lie for ten minutes.
Cache overrides in Postgres with a short TTL and re-read on every `speak()`.

### 4. Notion unreachable
**Handling:** reconcile is a no-op that logs and returns. Rules keep running on last-known state.
Degrade, never block — a Notion outage must not stop a reminder that was already scheduled.
**But:** after N consecutive failures (say 6 ≈ 1 hour), treat override state as **stale** and enter
conservative mode — suppress proactive sends, keep answering humans. Acting on hour-old override
data is worse than silence.

### 5. Postgres unreachable
Worse, because dedupe lives there.
**Handling:** hard stop on all proactive sends. **No dedupe means no sending** — a send without a
recorded dedupe key can duplicate on retry. Replies to humans may continue if they need no state.

### 6. Human edits a *status* field they shouldn't
They will. Someone will "fix" `Checkpoints fired`.
**Handling:** the next reconcile overwrites it wholesale (case 1). Because status is strictly
derived, a human edit is self-healing and harmless — this is *why* the mirror is derived rather
than merged. Mark the fields read-only in the Notion UI as a hint, and never read them back.

### 7. Event date changes in Notion after checkpoints fired
Date moves from Sep 14 to Sep 28; the T-7 reminder already went out.
**Handling:** recompute the schedule from the new date, and **un-fire** checkpoints that are now in
the future — delete their dedupe rows so they can fire again. This requires dedupe keys to be
`(ruleId, eventId, checkpoint)` rather than `(ruleId, eventId, day)`; a date-keyed dedupe cannot
express "this checkpoint moved." Fix the key shape before writing the schema.

### 8. Process was down for a day; checkpoints are overdue
Restart triggers a catch-up storm — T-7, T-1, and live reminders all fire at once.
**Handling:** a **staleness window** per rule. If a checkpoint is more than its window late
(e.g. 6h for reminders), mark it fired and **skip the send**. Sending a "tomorrow!" reminder three
days after the event is worse than silence. Log every suppression so it is visible, never silent.

### 9. Two Anya instances running
A stale process on the old VM plus the new one. Both tick; both send.
**Handling:** **Postgres advisory lock as leader election.** `pg_try_advisory_lock(<constant>)` at
boot; without the lock the process serves nothing and exits. One line, no coordination service.
This is the failure the borrowed-AWS arrangement (ADR 0004) makes more likely, not less — a
migration is exactly when two boxes briefly run.

### 10. Crash between "decided to speak" and "sent"
Either the message is lost, or a retry duplicates it.
**Handling:** **transactional outbox.** In one transaction, write the dedupe row **and** an outbox
row (`pending`). A separate worker sends and marks it `sent`. Crash before send → the row is still
`pending` and gets retried. Crash after send but before marking → the idempotency key stops the
platform from double-accepting. Never send inside the deciding transaction.

### 11. Partial social publish — X succeeded, LinkedIn failed
The worst common case, because it is publicly visible and half-done.
**Handling:** one outbox row **per platform**, never one per logical post. Each carries its own
idempotency key and retries independently. Anya reports partial success honestly ("posted to X,
LinkedIn failed — retrying"). Never retry the whole fan-out; that double-posts to X.

### 12. Notion page duplicated
An organiser duplicates the event page. Now two rows claim the same event.
**Handling:** `notion_page_id` is `UNIQUE`, so the duplicate becomes a second event. Detect
same-title-same-date collisions at reconcile and surface them to an organiser rather than guessing.
Merging is a human decision.

### 13. Event deleted or archived in Notion
**Handling:** never hard-delete locally. Mark the event `orphaned`, keep the mention cache (it is
historical data that must survive, research §22), and stop scheduling. Deletion of chapter history
should require an explicit human action, not a Notion tidy-up.

### 14. Clock and timezone
Chapter is IST; the VM is probably UTC.
**Handling:** store `timestamptz` everywhere; do all human-facing date arithmetic in the chapter's
zone via `luxon`. "T-1 day" means 1 day before the event in **IST**, not UTC minus 24h. The prior
`WhatsBot` codebase hardcoded `Africa/Lome` in every cron job — that is the bug this avoids.

## Concurrency control on the Notion read

Notion returns `last_edited_time` per page. Store it; skip re-parsing unchanged pages. That is a
cheap ETag equivalent and cuts most reconcile work. It is an optimisation, not a correctness
mechanism — correctness comes from level-triggering.

## What must exist in the schema before any of this works

- dedupe keyed `(ruleId, eventId, checkpoint)` — not by date (case 7)
- an `outbox` table with per-platform rows, `status`, `idempotency_key`, `attempts` (cases 10, 11)
- `notion_page_id UNIQUE` on events (case 12)
- `notion_last_edited_time` on events (concurrency control)
- `timestamptz` throughout, plus a stored chapter timezone (case 14)
- an advisory-lock constant reserved for leader election (case 9)

Getting these into the first migration is much cheaper than retrofitting them.

## Test checklist

Each case above is a test. The ones most worth writing first, because they are the ones that
silently do damage: **7** (date change un-fires checkpoints), **8** (catch-up storm suppression),
**10** (crash between decide and send), **11** (partial publish retry).
