# VM Migration (Same-Day Redeploy)

Operational runbook for plan 0005 Phase 7, edge case CD2: "VM needs to be replaced (account owner
changes jobs, instance dies)." ADR 0004 constraint 3 requires this to exist and be a same-day
operation — this is that document.

## Why this is supposed to be boring

ADR 0004 constraint 1: nothing irreplaceable lives on the instance. Concretely, as of 2026-08-14,
exactly three things are genuinely local-only to a given VM, and everything else already lives
somewhere durable:

| What | Where it actually lives | Survives a VM swap? |
|---|---|---|
| Task/event/role/memory/connection data | Postgres (Neon), external | Yes, automatically |
| Chat attachments | Cloudflare R2, external | Yes, automatically |
| Third-party OAuth (Notion, Gmail, ...) | Pipedream, external | Yes, automatically |
| Per-scope filesystem workspaces | **Local disk** — `.anya-workspaces/` | Only via backup/restore, below |
| WhatsApp auth session | **Local disk** — `.wa-session/` | No — re-pair instead, below |
| Dedicated Claude CLI config dir | **Local disk** — `.anya-claude-config/` | Don't copy it — but the new box needs a fresh `claude auth login` before it will start (step 5) |
| `.env` itself | **Wherever you put it** | Only if you kept a copy off-box |

So a migration is: stand up the new box the normal way, bring the two things that need bringing,
and re-pair the one thing that can't be brought.

## Steps

1. **Provision the new box** exactly per `agents/workflows/vm-deployment.md` — same script, same
   process. Do this *before* decommissioning the old one if the old one is still reachable; if
   it's already gone (the "instance died" half of CD2), skip straight to step 4's re-pair path.

2. **Restore `.env`.** This is the one piece of local state this codebase cannot regenerate or
   fetch from anywhere — if the only copy lived on the dead VM and wasn't kept anywhere else
   (a password manager, encrypted note, whatever the deployment's own practice is), it has to be
   rebuilt field-by-field from each credential's own source. Worth stating plainly: **back up
   `.env` itself, off-box, before you need this runbook**, not as part of running it.

3. **Restore workspace data**, if the old box is still reachable to have backed up from, or if
   `pnpm backup:workspaces` was already running on a schedule (it's a standalone script, meant to
   be cron'd — see its own doc comment — not a live scheduler job):
   ```
   pnpm restore:workspace -- --scope 'private:<jid>'
   pnpm restore:workspace -- --scope 'group:<jid>'
   pnpm restore:workspace -- --scope organisers
   pnpm restore:workspace -- --scope internal
   ```
   Once per scope that actually has data — `listAllWorkspaces` (or simplest, `pnpm backup
   :workspaces`'s own last-run output) tells you which scopes exist. Restoring is additive: it
   never deletes a file already present at the destination, so running it against a scope that
   has nothing to restore is a safe no-op, not a risk.

   **Verified live, 2026-08-14** (real Postgres, real R2, not a mock): wrote a real file into a
   real scope's workspace, ran `pnpm backup:workspaces`, deleted the scope's local directory
   entirely (simulating the old VM being gone), ran `pnpm restore:workspace` for that scope on
   what stood in for the new box, and confirmed the restored file's content matched the original
   byte-for-byte. This is the one part of this runbook that's been actually run end-to-end, not
   just designed, per plan 0005's own exit criterion for this phase — everything else above
   follows directly from constraint 1's design (external Postgres/R2/Pipedream don't need a
   migration step at all) rather than needing its own separate live test.

   *(The drill's test data — the local file, its `workspaces` row, and its R2 snapshot object —
   was all cleaned up afterward; nothing from this test is left in the real database or bucket.)*

4. **Re-pair WhatsApp**, since the session itself is genuinely local-only and does not have a
   backup/restore path (unlike workspaces) — `.wa-session/`'s contents are effectively a live
   credential, and copying that file to a second box would mean two processes racing to use the
   same WhatsApp Web session, not a clean handoff. Follow
   `agents/workflows/whatsapp-pairing.md`'s "First pairing (or after a fatal disconnect requiring
   re-pair)" section on the new box. If the old box is still up, log the linked device out from
   the phone first (Settings → Linked Devices) so the old session can't come back and race the
   new one.

5. **Do not bring `.anya-claude-config/` — but do not expect a fresh one to be enough either.**
   It holds no durable state worth preserving, so nothing in it should be copied. What changed on
   2026-08-20: `scripts/provision-vm.sh` now creates the directory explicitly (step 8, alongside
   `.wa-session` and `.anya-workspaces` — systemd refuses to start a unit whose `ReadWritePaths`
   name a path that does not exist), and step 12 **stops provisioning outright** when that directory
   holds no `claude` login and `ANTHROPIC_API_KEY` is blank, because `resolveDefaultProvider` throws
   `NoUsableClaudeProviderError` at boot in exactly that state. So a swap onto the subscription path
   carries one interactive step this document used to say it did not:

   ```
   sudo -u anya env CLAUDE_CONFIG_DIR=/opt/anya/.anya-claude-config claude auth login
   ```

   It takes a minute and it is unavoidable — but it is not "regenerate fresh and carry on", and ADR
   0004 constraint 3 ("a written migration path stays current") requires this file to say so.

6. **Confirm and decommission.** Send a real message through the new box, confirm the reply and a
   clean `journalctl` turn, confirm `pnpm health-check` passes. Only then terminate/hand back the
   old instance — per `agents/workflows/secret-rotation.md`'s own "confirm before you revoke"
   ordering, don't destroy the old box before confirming the new one actually works.

## What this deliberately does not cover

**Rotating any credential as part of a migration** — that's a separate concern
(`agents/workflows/secret-rotation.md`), only needed here if the migration itself was
triggered by a suspected compromise rather than routine account/instance churn. A routine
migration (owner changed jobs, instance simply died) needs none of that; carry `.env` forward
as-is.
