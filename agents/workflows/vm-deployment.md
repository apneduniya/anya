# VM Deployment (First Boot)

Operational runbook for plan 0005 Phase 7 (executing ADR 0004). Read this before provisioning a
fresh VM to run Anya — whether that's the AWS `t3.small` in `ap-south-1` ADR 0004 names, the
Hetzner CX23 fallback (ADR 0003), or a chapter-owned box later (ADR 0004's own preferred end
state, not yet decided — see that ADR's "Alternatives considered"). `scripts/provision-vm.sh` is
deliberately plain bash against a plain Debian-family Linux box, not provider-specific IaC, so
nothing below should need to change based on which of those it actually is.

## Before you start

- **A dedicated SIM for WhatsApp, never a personal number** (ADR 0002, `.env.example`) — this is
  the single rule most likely to put a real person's WhatsApp account at risk if skipped.
- **The account owner has been told what's running here** (ADR 0004 constraint 4) — unofficial
  WhatsApp automation violates WhatsApp's ToS, and that exposure lands on the linked phone number,
  not on whoever administers the host. Tell them before it runs, not after.
- **Postgres (Neon) already exists and its connection string is in hand.** Nothing about
  provisioning creates a database — ADR 0004 constraint 1 keeps Postgres external on purpose, so
  the VM stays genuinely disposable. **Use the DIRECT endpoint, not the `-pooler` one** — leader
  election takes a session-scoped advisory lock, and a transaction pooler does not release it when
  the client disconnects, so a pooled `DATABASE_URL` leaks the lock permanently and nothing can
  start again (a real two-hour outage, 2026-08-21). `src/index.ts` refuses to boot on a URL it can
  *recognise* as pooled — Neon's `-pooler` host, a `.pooler.` host, port 6432 or 6543 — so those
  fail loudly at startup naming this line instead of flapping. **That check is a net, not a
  guarantee**: a PgBouncer on the default 5432, an RDS Proxy, or any pooler whose hostname does not
  advertise itself passes it and boots. Read `src/db/index.ts`'s module comment before assuming
  you are covered by the check rather than by this line being right.
- **Every credential in `.env.example` is either obtained or deliberately left blank** (blank is a
  supported, absent-means-disabled state for most of them — see each field's own comment). Fill
  in `.env` *before* running the provisioning script's later steps; it will stop and tell you if
  `.env` doesn't exist yet at the point it's needed.

## Provisioning

1. Get a fresh VM (`t3.small` minimum per ADR 0004 — `t3.micro`'s 1 GB is too tight for a Node
   process plus `claude` CLI subprocesses). SSH access, sudo, outbound internet.
2. Copy `scripts/provision-vm.sh` to the box (or clone the repo first and run it from there — it
   clones/pulls the rest of the repo itself either way).
3. Run it:
   ```
   sudo ./provision-vm.sh <git-remote-url> [branch]
   ```
   It installs Node 24 and pnpm (matching `package.json`'s own `engines`/`packageManager` fields
   exactly, not whatever the distro repos carry), creates a dedicated unprivileged `anya` service
   user (never root — a compromised subprocess should hold only this one directory's permissions),
   clones the repo to `/opt/anya`, installs dependencies, and builds.
4. **It will stop here** if `/opt/anya/.env` doesn't exist yet. Copy `.env.example` to `.env`, fill
   in every value, `chown anya:anya .env && chmod 600 .env`, then re-run the same command — every
   step above is idempotent, so re-running is the intended flow, not a workaround.
5. Re-running past that point: installs Playwright's Chromium *only* if `ANYA_BROWSER_ENABLED=true`
   is actually set (no point spending disk/bandwidth on an unused binary otherwise), runs pending
   database migrations against the external Postgres, installs and enables the systemd units
   (`anya.service` for the process itself, `anya-health-check.timer` for CD6's periodic resource
   check — every 5 minutes, see `scripts/health-check.ts`).

## First start

1. Sanity-check before starting the real service:
   ```
   sudo -u anya pnpm --dir /opt/anya run health-check
   ```
   Confirms the box itself (memory/load/disk) is in a reasonable state before Anya's own process
   ever touches it — a fresh VM failing this immediately points at something wrong with the
   instance itself, not with Anya.
2. Start it:
   ```
   sudo systemctl start anya.service anya-health-check.timer
   sudo journalctl -u anya.service -f
   ```
3. **If this is a genuinely first pairing** (no existing `.wa-session/` carried over — see
   `agents/workflows/vm-migration.md` if this VM is replacing an existing one, which is a
   different path), follow `agents/workflows/whatsapp-pairing.md`'s "First pairing" section now.
   The pairing code appears in the same log stream you're already watching.
4. Confirm `chapter_groups`/organization seeding: if this is a genuinely new deployment (not a
   migration), run `pnpm seed:org <path-to-profile.ts>` once per `agents/workflows/` — actually,
   this predates this runbook and lives in `AGENTS.md`'s own module description of
   `scripts/seed-organization.ts`; do that before or shortly after first pairing, whichever is
   more convenient, since neither depends on the other.
5. Confirm end-to-end: send a real message into the configured group or organiser DM and watch
   both the WhatsApp reply and `journalctl` for a clean turn.

## Verifying CD1 (fresh boot, first deploy) is actually satisfied

Per plan 0005 Phase 7's own edge-case table: "config entirely from environment... first boot is
'clone, install, set env, start'." Confirm that's genuinely true for this instance:

- `pnpm health-check` passes (or its warnings are understood and acceptable — e.g. a fresh `t3
  .small` running close to its 2 GB floor under real load is expected, not necessarily a problem;
  see that script's own threshold comments).
- `systemctl status anya.service` shows `active (running)`, not `activating` or repeatedly
  restarting — `RestartSec=10`/`StartLimitBurst=5` in `deploy/anya.service` means a genuine
  crash-loop shows up as the unit going to a *failed* state within about a minute, not silently
  retrying forever.
- No local files exist that shouldn't (ADR 0004 constraint 1) — `/opt/anya` should contain
  exactly the WhatsApp session (`.wa-session/`), per-scope workspaces (`.anya-workspaces/`), and
  the dedicated Claude config dir (`.anya-claude-config/`) as its own local state; everything
  else (memories, task data, connections) lives in Postgres/R2/Pipedream, off-box.

## Known gaps, stated plainly

- **This runbook covers code and tooling only as of 2026-08-14** — no live instance has actually
  been provisioned against it yet on the account this deployment will use (a deliberate choice:
  writing and reviewing the tooling first, provisioning as a separate, explicit next step). Treat
  every step above as carefully written but not yet battle-tested against a real fresh VM; the
  first real run of this runbook is itself a useful test of the runbook.
- **AWS vs. a chapter-owned account is still undecided** (plan 0005 Phase 7's own open question,
  restated in ADR 0004's "Alternatives considered"). This runbook is written assuming the borrowed-
  account model ADR 0004 currently describes; nothing above should need to change if that decision
  moves later, since Phase 7's whole design goal is that a VM swap is a redeploy, not a rewrite —
  see `agents/workflows/vm-migration.md`.
