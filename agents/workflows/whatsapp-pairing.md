# WhatsApp Pairing and Re-pairing

Operational runbook for `transport/`. Read this before touching the dedicated SIM or the VM's
session directory. Referenced directly from fatal log lines
(`transport: fatal disconnect (...) — see agents/workflows/whatsapp-pairing.md#re-pairing`), so
keep the heading anchors below stable.

**Before anything else: this must be the dedicated SIM, never a personal number** (ADR 0002,
`.env.example`). Unofficial WhatsApp automation risks the linked number; a personal number puts a
real person's WhatsApp account at risk, not just a chapter asset.

## Why pairing-code, not QR

The AWS VM (ADR 0004) is SSH-only — no camera, no display. A QR code would have to be rendered as
ASCII in a terminal and scanned by pointing a phone camera at that rendering over SSH, which is
fragile: latency, monospace-font rendering fidelity, and terminal color handling all affect
whether it scans cleanly. A pairing code is just an 8-character string read off a log line and
typed into the phone — no camera dependency at all. `WHATSAPP_AUTH_METHOD=pairing` is the default
in `.env.example` for exactly this reason.

**Budget matters here:** zaileys' `authGuard` caps pairing-code requests at **3 attempts by
default**, with escalating cooldowns, before emitting `auth-exhausted` (a terminal state — see
`docs/decisions/0007-whatsapp-session-storage.md` and `src/transport/zaileys/index.ts`). Follow
the steps below in order rather than restarting the process repeatedly "to see what happens" —
each restart that requests a fresh pairing code spends one of those three attempts.

## First pairing (or after a fatal disconnect requiring re-pair)

1. SSH into the VM. Confirm no other instance of the process is running (`ps` / `systemctl status`
   — the Postgres advisory lock would otherwise prevent a second instance connecting anyway, but
   confirm to avoid confusion in the logs).
2. In `.env`, confirm:
   - `WHATSAPP_AUTH_METHOD=pairing`
   - `WHATSAPP_PHONE_NUMBER=<dedicated SIM digits, E.164 format, no leading '+'>`
   - Leave `WHATSAPP_GROUP_JID` **unset** on a true first pairing — see "Discovery mode" below if
     you don't already know the value.
3. Start the process (`pnpm dev` or the systemd unit, per your deployment). Watch the logs for:
   ```
   transport: pairing code ready — enter this on the dedicated SIM's WhatsApp
   (Linked Devices > Link with phone number)
   ```
   The code is logged at `info` deliberately — it is the only way to retrieve it on a headless
   box, and it is short-lived and single-use, unlike the phone number (which the logger does
   redact — see `src/lib/logger.ts`).
4. On the **dedicated SIM's handset**: WhatsApp → **Settings → Linked Devices → Link with phone
   number** → enter the code exactly as logged.
5. Watch the logs for `transport: connected`. If `auth-exhausted` appears first instead, **stop** —
   do not immediately restart. Wait out the cooldown zaileys reports, or see
   [Recovering from `auth-exhausted`](#recovering-from-auth-exhausted) below.
6. Confirm the connection is real by sending a message from another phone into the target group
   and watching it appear in the logs (see "Discovery mode" if `WHATSAPP_GROUP_JID` isn't set yet).

## Discovery mode: finding `WHATSAPP_GROUP_JID`

**Note (ADR 0013):** `WHATSAPP_GROUP_JID` below is the bootstrap path for a brand-new deployment
with no organization seeded yet — it is additive with, not a replacement for, `chapter_groups`
(one row per WhatsApp group, each optionally domain-scoped, seeded via an org profile's `groups`
list and `pnpm seed:org`), which is the primary, ongoing, multi-group mechanism once an
organization exists. This section is still the right way to find a group's JID the first time,
before any profile has been seeded.

You don't know the group's JID until the bot is already receiving messages from it — so
`WHATSAPP_GROUP_JID` is deliberately **not** required at config-load time (see `src/index.ts`).
With it unset, every inbound group message logs:

```
discovery mode: no WHATSAPP_GROUP_JID set — set this env var to the chatId above, then restart
```

1. Once paired and connected, ask someone to send any message in the chapter's WhatsApp group.
2. Copy the `chatId` field from that log line into `.env`'s `WHATSAPP_GROUP_JID`.
3. Restart the process. Confirm the echo-reply smoke test now works (send a text message in the
   group; the bot should reply "pong" once `ANYA_DRY_RUN=false`).

## Re-pairing

Triggered by a **fatal disconnect** — `logged-out`, `connection-replaced`, or `forbidden`. zaileys
has already cleared the local auth store automatically; the fatal log line names this file and
this heading explicitly. Follow [First pairing](#first-pairing-or-after-a-fatal-disconnect-requiring-re-pair)
above from step 2 — `WHATSAPP_GROUP_JID` should already be known from last time, so it can stay set.

**`connection-replaced` specifically** means the same account got linked somewhere else — confirm
with whoever has the dedicated SIM handset that nobody re-linked it manually (e.g. re-scanning a
stale QR, or another process pointed at the same session) before re-pairing, or you'll just repeat
the same conflict.

## Recovering from `auth-exhausted`

This is a **terminal** connection state (`src/transport/types.ts`'s `ConnectionState`) — the
process will not retry on its own. It fires from three distinct causes, all handled the same way:

1. zaileys' own QR/pairing-attempt budget exhausted (3 pairing attempts / 5 QR attempts by
   default, each with escalating cooldowns).
2. A fatal disconnect (`logged-out` / `connection-replaced` / `forbidden`).
3. **Repeated `bad-session` disconnects** — 3 occurrences within a 10-minute window
   (`src/transport/zaileys/errors.ts`'s `createBadSessionCounter`). zaileys itself still classifies
   a single `bad-session` as retryable, but its own docs flag repeated occurrences as corrupted
   creds where retrying will never help — this adapter stops trusting the retry after the
   threshold and shuts the connection down cleanly rather than let it spin.

**Recovery is the same regardless of cause:**

1. Stop the process if it's still running.
2. Delete the session directory (`WHATSAPP_SESSION_DIR`, default `.wa-session/`) — the creds are
   already corrupted or invalidated; there is nothing to preserve.
3. Follow [First pairing](#first-pairing-or-after-a-fatal-disconnect-requiring-re-pair) from step 2.

## Guarding against a crash-loop burning the auth budget

zaileys' `authGuard`/`operationGuard` counters are **in-memory**, reset on every process restart —
this is a real, verified risk (`connection/auth-guard.d.ts`, cross-referenced against GitHub issue
`#34`), not a hypothetical. A bug causing repeated crash-restarts right after `connect()` resets
those counters every time, so zaileys' own protection never trips even as real requests keep going
out — the process supervisor is the only thing standing between a bug and WhatsApp's real,
unpublished rate-limit thresholds.

If deploying under systemd, set a genuinely conservative restart policy:

```ini
[Service]
Restart=on-failure
RestartSec=30
StartLimitBurst=5
StartLimitIntervalSec=600
```

At most 5 restarts in any 10-minute window, 30 seconds apart; beyond that, systemd gives up and
the unit stays down. **A dead process sitting idle is strictly safer than one crash-looping
against a rate-limited WhatsApp connection** — the cost of over-throttling a restart is a few
extra minutes of downtime for a GDG chapter bot; the cost of under-throttling is risking the
linked number.

## What "fatal" actually means for alerting

There is **no external alerting channel** for a fatal disconnect — the normal channel (an
organiser WhatsApp DM) is unavailable precisely because the failure *is* the WhatsApp connection.
This is a deliberate scope decision, not a gap: logs-only, with the fatal line naming this
document, is the right amount of infrastructure for a volunteer-run GDG bot. Check the process
logs periodically, or wire your own external log-based alert if your deployment already has one —
this project does not provision a paging channel for it.
