# Secret Rotation

Operational runbook for plan 0005 Phase 7, edge case CD5 ("Secrets need rotation after a suspected
host compromise"). Read this before rotating any credential Anya holds, and especially before a
suspected host compromise (ADR 0004 constraint 2: "every token must be revocable independently").

**The one thing to internalize before anything else:** on the borrowed-account threat model ADR
0004 describes, whoever administers the host can read its memory and disk — meaning any credential
that was ever decrypted into that process's memory should be treated as potentially seen, regardless
of how it's encrypted at rest. Rotating a *key* alone (the broker's own encryption key, for example)
does not undo that exposure. The real mitigation for a suspected host compromise is rotating every
underlying credential's *value* at its own source — everything below is organized around that.

## Order matters

Rotate in this order so nothing goes dark mid-rotation:

1. Generate the new value at the credential's own source (below has each one).
2. Update `.env` (or the deployment's real secret store) with the new value, **without restarting
   yet**.
3. Restart Anya's process (`systemctl restart anya.service`, or the deployment's equivalent).
4. Confirm the new value actually works (each entry below says how).
5. Only then revoke/delete the *old* value at its source. Revoking first and restarting second
   means Anya is down until the restart completes — backwards from what you want during an
   incident.

## Per-credential rotation

### `DATABASE_URL` (Neon)

Generate a new role password or connection string from the Neon console. Update `.env`, restart,
confirm with `pnpm health-check` (which touches nothing DB-related directly, but a failed restart
from a bad connection string surfaces immediately in `journalctl -u anya.service`) or simply confirm
the process logs a clean boot. Revoke the old role/password in Neon once confirmed.

### `ANTHROPIC_API_KEY`

Generate a new key in the Anthropic Console. Update `.env`, restart, confirm with one real message
turn (`pnpm mock:whatsapp` locally, or a real WhatsApp message in production). Revoke the old key in
the Console once confirmed — this immediately invalidates every session using it, so confirm the new
key works *before* this step, not after.

### `OPENAI_API_KEY`

Same shape as above, but lower-stakes (ADR 0014: embeddings only, never inference — recall degrades
gracefully to full-text/trigram if this is briefly wrong or absent). Rotate whenever convenient; no
special urgency relative to the others here.

### Pipedream (`PIPEDREAM_CLIENT_ID`/`PIPEDREAM_CLIENT_SECRET`)

Regenerate the client-credentials pair from the Pipedream Connect project dashboard
(`proj_Das5Xno` per `.env.example`'s comment, or whichever project the deployment actually uses).
This is Anya's own deployment-level auth to Pipedream's API — distinct from any end-user's own
OAuth to a connected app (Notion, Gmail, ...), which Pipedream itself holds and rotating this pair
does not touch. Update `.env`, restart, confirm with `pnpm check:pipedream-annotations` (exercises
a real Pipedream API call) or a real `list_connections` chat turn. Revoke the old pair in the
dashboard once confirmed.

### Cloudflare R2 (`R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`)

Generate a new S3-compatible credential pair from the R2 bucket's settings — never reuse the
Cloudflare API token (`cfat_...`) shown at bucket creation, which is a different, broader-scoped
credential this codebase never needs (see `.env.example`'s own note). Update `.env`, restart,
confirm by sending or retrieving one real attachment in a live chat turn. Revoke the old key pair
in the Cloudflare dashboard once confirmed.

### `BROKER_ENCRYPTION_KEY` — different from every credential above

This key does not get regenerated at an external source and swapped in — it's a local secret this
codebase invented, and simply changing it in `.env` and restarting **destroys every currently-stored
credential** (`pgp_sym_decrypt` fails outright under the wrong key — verified directly, not assumed,
see below). Rotating it requires re-encrypting every existing row first:

```
pnpm rotate:broker-key <new-key>
```

Reads the *current* key from `BROKER_ENCRYPTION_KEY` in the environment (same as every other reader
of it) and takes the *new* key only as a CLI argument — deliberately never read from `.env` itself,
so the script can't accidentally run with old-key === new-key from a stale environment. Every active
row is decrypted under the old key and re-encrypted under the new one inside a single transaction,
with a round-trip check per row before anything commits — a wrong new key (typo) fails loudly and
rolls back everything rather than leaving some rows rotated and others not.

**Only after that command succeeds**, update `BROKER_ENCRYPTION_KEY` in `.env` to the new value and
restart. Generate a new key with `openssl rand -hex 32` or equivalent — never something memorable.

**Verified live, 2026-08-14** (real dev Postgres, real `pgcrypto`, not a mock): inserted a real test
credential encrypted under a throwaway key, ran `rotate:broker-key` against a second throwaway key,
then confirmed directly against the row — the *old* key now fails with `pgcrypto`'s own "Wrong key
or corrupt data" error, and the *new* key decrypts to the exact original plaintext. Test row deleted
after. This is the one piece of this runbook that's been run, not just designed, per plan 0005's own
exit criterion for this phase.

**What this specifically does not fix**, restated from the top of this file: if the *host* is
compromised, an attacker who already captured a decrypted value in-process memory keeps it — this
command protects the key going forward, not values already read. If host compromise is suspected,
also rotate every individual stored credential's own value via the relevant tool once Phase 4 (the
first real consumer of the broker) exists, or via direct `storeCredential` calls today.

### WhatsApp session (`.wa-session/`)

Not a "rotate the value" credential — see `agents/workflows/whatsapp-pairing.md`. If the session
itself is suspected compromised (not just the host it runs on), the actual mitigation is logging the
linked device out from the phone's own WhatsApp app (Settings → Linked Devices), which invalidates
the session file immediately, then re-pairing per that runbook's "First pairing" section. There is no
partial-rotation concept here — it's binary: paired or re-paired from scratch.

### Anything published via `tools/connections/` (Notion, Gmail, other Pipedream-brokered apps)

These are **not** Anya's own deployment credentials — they're per-person OAuth connections a chapter
member made via `connect_app`, held by Pipedream on that person's behalf (`tools/pipedream/`'s own
module doc: "the vendor enforces access control on its own side"). Rotating one of these is that
person's own action (revoking and reconnecting via `revoke_connection`/`connect_app`), not a
deployment-level secret this runbook covers. If host compromise is suspected, every *connection*
scope should be reviewed (`list_connections`) since a compromised host could have read the
`x-pd-external-user-id` values used to reach them via Pipedream's hosted MCP endpoint — but the
underlying OAuth tokens themselves are never present on this host at all (ADR 0011 §3's whole point:
Anya reaches every capability through MCP, never a locally-held vendor credential).

### `ANYA_HEALTH_PING_URL` (dead-man's switch)

Capability-bearing rather than access-granting, and the distinction matters for how urgently this
gets rotated: the URL grants no read access to anything, but anyone holding it can POST a success
ping and thereby **silence the outage alarm** while Anya is down. That is a monitoring-integrity
problem, not a data-exposure one — so it does not need the drop-everything treatment the broker key
or the WhatsApp session get, but it does need doing, because a compromised host means whoever took
it can now hide the next outage from you.

Rotate by creating a new check in the monitoring provider (healthchecks.io — see
`docs/research/platform-research.md` §31), putting its URL in `.env`, restarting, confirming one
successful ping arrives on the new check, then deleting the old one. Deleting first would leave a
window with no monitoring at all.

`ANYA_ALERT_COMMAND` alongside it is not itself a secret, but it commonly *embeds* one (a Slack
webhook URL, an API token in a `curl`). Rotate whatever it embeds by that vendor's own process, and
remember this file is where someone will look for it — a webhook URL pasted into an alert command is
easy to forget precisely because it does not look like a credential field.

## After any rotation, suspected-compromise or routine

- Confirm the process actually restarted cleanly (`systemctl status anya.service`,
  `journalctl -u anya.service -n 50`).
- Run `pnpm health-check` once — a bad rotation that left the process in a crash-loop is exactly
  the kind of thing CD6's monitoring should catch, and this confirms the monitoring path itself
  still works right after a restart.
- If the rotation was compromise-driven rather than routine, also work through
  `agents/workflows/vm-migration.md` — a suspected-compromised host is a real candidate for the
  "replace the box entirely" path, not just a credential swap on the same instance.
