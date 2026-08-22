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
- **Decide the model provider before you provision, because it changes what "done" means.** With
  `ANTHROPIC_API_KEY` blank, this deployment can only reply through a real `claude` CLI
  subscription session, and `resolveDefaultProvider` (`src/agent/rocky/index.ts`) throws
  `NoUsableClaudeProviderError` at boot if it can't find one — a crash-loop, not a degraded mode.
  See "The Claude CLI" below; the provisioning script now stops with instructions rather than
  letting that reach systemd.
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
   exactly, not whatever the distro repos carry), installs the Claude Code CLI system-wide at the
   version pinned in the script, creates a dedicated unprivileged `anya` service user (never root —
   a compromised subprocess should hold only this one directory's permissions), clones the repo to
   `/opt/anya`, installs dependencies, and builds.
4. **It will stop here** if `/opt/anya/.env` doesn't exist yet. Copy `.env.example` to `.env`, fill
   in every value, `chown anya:anya .env && chmod 600 .env`, then re-run the same command — every
   step above is idempotent, so re-running is the intended flow, not a workaround.
5. **It will stop a second time** if `ANYA_CLAUDE_CONFIG_DIR` names a directory with no
   `claude` login in it and `ANTHROPIC_API_KEY` is blank — see "The Claude CLI" below. Log in
   once, then re-run.
6. Re-running past that point: installs Playwright's Chromium *only* if `ANYA_BROWSER_ENABLED=true`
   is actually set (no point spending disk/bandwidth on an unused binary otherwise), runs pending
   database migrations against the external Postgres, installs and enables the systemd units
   (`anya.service` for the process itself, `anya-health-check.timer` for CD6's periodic resource
   check — every 5 minutes, see `scripts/health-check.ts`).

## When the unit gives up, and what puts it back

`deploy/anya.service` carries `StartLimitIntervalSec=300` / `StartLimitBurst=5` in `[Unit]`, where
systemd actually reads them. They sat in `[Service]` until 2026-08-20 and were silently ignored —
`systemd-analyze verify` was the only thing that said so — which meant the crash-loop detection this
runbook tells you to look for could never have fired.

Making them real has a consequence worth stating plainly: five failures fit inside ~50 seconds of
that 300s window, so the unit reaches `failed` and, unaided, **stays there**. The failures that
deserve a retry are all transient — a Neon scale-to-zero cold start, a `network-online.target` race
at boot, or the deliberate leadership-lock exit when another instance holds the advisory lock. Under
the previously-ignored config every one of those self-healed.

`anya-watchdog.timer` is the other half. Every five minutes it checks `systemctl is-failed --quiet
anya.service` and, only for the `failed` state, clears the limit and restarts. A unit you stopped
deliberately is left alone. The point is not that it retries — deleting the start limit would do
that — it is that **every attempt writes a journal line**, so a real misconfiguration reads as a
repeating timestamped record of the box trying and failing rather than a silent restart loop:

```
journalctl -u anya-watchdog.service --since '1 hour ago'
```

A transient costs at most five minutes of silence in the group. A genuine fault is loud. If you see
that line repeating, read `journalctl -u anya.service` — the watchdog is a symptom, not a fix.

## Local state directories

`deploy/anya.service` runs under `ProtectSystem=strict` and names three `ReadWritePaths`
(`.wa-session`, `.anya-workspaces`, `.anya-claude-config`). **systemd refuses to start a unit whose
`ReadWritePaths` point at a path that doesn't exist** — it fails while setting up the mount
namespace, and what you see is a unit that never starts plus an error about namespacing, nothing
that mentions Anya. All three are gitignored (they're runtime state, correctly absent from a fresh
clone), and the app can't create them itself because `/opt/anya` is read-only by the time it runs.
`provision-vm.sh` creates them; found on the first real run of this runbook, 2026-08-19.

## The shell sandbox — bubblewrap and socat

`agent/exec-sandbox.ts` builds every `use_shell` turn's settings with **`failIfUnavailable: true`**
and `network: { tlsTerminate: {} }`. That refusal is the point — "sandboxed" is the promise
`use_shell` makes, so a host that cannot deliver one must not run the command anyway. The
consequence for deployment is that missing host tools do not degrade the feature, they **refuse the
whole session**.

The CLI's error surfaces inside the model backend, so all Anya can report is
`agent: turn ended with a backend-surfaced error event` / `result ended with subtype=error`. Nothing
in that message mentions sandboxing, a missing package, or `use_shell`.

This is exactly how the first real deployment failed on 2026-08-21: **group turns worked and every
DM failed.** The organiser-DM bypass grants the full capability set including `use_shell`, so only
DMs attached the sandbox — and the box had `bubblewrap` but not `socat`. The diagnosis was a
side-by-side of the two `agent: resolved this turn's tool surface` lines, where the DM's read
`hasShellCapability: true, execSandboxAttached: true` and the group's read `false, false`.

`provision-vm.sh` installs both unconditionally. Not gated the way Chromium is: `use_shell` is a
per-turn capability rather than an env flag, so there is nothing to read at provisioning time that
predicts whether a turn will need it — and these are a few hundred kilobytes against Chromium's
~650 MB. To check a host by hand:

```
command -v bwrap socat
```

## The browser primitive

`ANYA_BROWSER_ENABLED=true` is the one switch in `.env` that changes what the *host* needs, not
just what Anya will do with a turn. Three things, all verified against a real box on 2026-08-20:

- **`PrivateTmp=yes` is mandatory**, and it's in `deploy/anya.service` for this reason.
  `ProtectSystem=strict` leaves `/tmp` read-only along with everything else, and Playwright's first
  act on `launchPersistentContext` is an artifacts `mkdtemp` under `/tmp` — so without it the very
  first browser tool call fails with `EROFS: read-only file system, mkdtemp
  '/tmp/playwright-artifacts-…'` before Chromium is even spawned. Nothing about that error mentions
  the browser, `/tmp`, or systemd hardening in a way that points at the cause.
- **Provisioning installs Chromium in two steps, not one.** `playwright install --with-deps` cannot
  work here: the deps half needs root (apt), and the browser half must *not* be root, because
  Playwright caches browsers under the invoking user's `$HOME`. A root-owned cache in
  `/root/.cache/ms-playwright` is unreadable to the service, which fails at runtime rather than at
  provisioning time. Budget ~650 MB of disk for the two Chromium builds plus ffmpeg, on top of the
  apt deps.
- **Flipping this on an already-provisioned box means re-running provisioning**, not just
  restarting the service — the browser isn't there until the script installs it.

Resource-wise it is cheaper than it looks: measured under the real unit's cgroup with four pages
open, peak was **234 MB**, comfortably inside `MemoryMax=1536M`. The `headless: true` path uses
Playwright's `chrome-headless-shell`, and `NoNewPrivileges=true` did not block its sandbox. Note the
per-scope browser profile lives *inside* that scope's workspace and counts against
`ANYA_WORKSPACE_QUOTA_BYTES` (500 MB by default) — a long-lived profile is a real claim on that
budget.

## The Claude CLI

Anya's main conversation runs through the `claude` binary whenever a real subscription is usable
(`resolveDefaultProvider` prefers the `claude-cli` provider over billing `ANTHROPIC_API_KEY` — this
codebase's "never bill a turn against API credits when a subscription is available" posture). Three
things about that are specific to the VM path and easy to get wrong:

- **It must be installed system-wide, not per-user.** `vendor/rocky-proxy/claude-cli/src/provider.ts`
  invokes it by bare name (`run('claude', ['--version'])`), resolved from `PATH` — and under systemd
  that's the minimal default `PATH`. The per-user native installer (`claude.ai/install.sh`) puts the
  binary in the *invoking* account's `~/.local/bin`, which the `anya` service user cannot read and
  systemd would not find anyway. `provision-vm.sh` uses `npm install -g`, whose symlink lands in
  `/usr/bin`.
- **`ANYA_CLAUDE_CONFIG_DIR` is effectively mandatory here**, despite `.env.example` describing it as
  optional. `deploy/anya.service` runs under `ProtectSystem=strict`, so the whole filesystem is
  read-only except its three `ReadWritePaths` — the service user's own `$HOME` included. A CLI
  writing to the default `~/.claude` cannot work. Set it to `/opt/anya/.anya-claude-config`, which
  the unit already whitelists for exactly this reason.
- **The login must be performed as the service user, against that same directory.** `anya` has a
  `nologin` shell, and `sudo` resets the environment, so:

  ```
  sudo -u anya env CLAUDE_CONFIG_DIR=/opt/anya/.anya-claude-config claude auth login
  ```

  Not the operator's own config dir — that one holds their entire Claude Code history across every
  project, not just Anya (same reasoning `agents/workflows/local-docker.md` gives for the
  container's dedicated dir).

Verifying it worked is not `claude --version`. `isClaudeCliUsable` checks *both* the binary
(`isAvailable()`) and `claude auth status` against `ANYA_CLAUDE_CONFIG_DIR` — the 2026-08-15 fix
documented in its own doc comment exists because an earlier version probed a different directory
than a real turn used, passed, and then failed every single turn. The honest confirmation is the
boot log line `agent: using the claude CLI session` with `provider: claude-cli`; a
`falling back to ANTHROPIC_API_KEY` warning or a boot-time `NoUsableClaudeProviderError` means the
login didn't land where the probe looks.

## First start

1. Sanity-check before starting the real service:
   ```
   cd /opt/anya && sudo -u anya pnpm run health-check
   ```
   `--dir` is not enough and `cd` is not cosmetic: corepack resolves
   `packageManager` from the *current working directory*, not from `--dir`, so run
   from root's shell it dies on `EACCES ... open '/root/package.json'` before pnpm
   ever starts. Verified on the first real run, 2026-08-21.

   Confirms the box itself (memory/load/disk) is in a reasonable state before Anya's own process
   ever touches it — a fresh VM failing this immediately points at something wrong with the
   instance itself, not with Anya.
2. Start it:
   ```
   sudo systemctl start anya.service anya-health-check.timer anya-watchdog.timer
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

## Updating an existing deployment

Everything above is first boot. This runbook had no answer for "a PR merged, now what" until
2026-08-21, when that gap cost three separate hand-rolled deploys in one session — one of them
nearly restarted the service to activate a change that, on inspection, needed no restart at all.
`scripts/provision-vm.sh` is the wrong tool for this: it reinstalls system packages and rewrites
systemd units every run, which is safe (idempotent) but wasteful for a plain code update.

1. **Pull and rebuild, every time, no exceptions:**
   ```
   git -c safe.directory=/opt/anya -C /opt/anya fetch origin main
   git -c safe.directory=/opt/anya -C /opt/anya reset --hard origin/main
   chown -R anya:anya /opt/anya
   sudo -u anya bash -c "cd /opt/anya && pnpm install --frozen-lockfile && pnpm build"
   ```
   Run `git status --short` before the `reset --hard` regardless of how routine this feels — this
   deployment's own model keeps no local edits on the box, but that is a property to verify, not
   assume, and `reset --hard` discards whatever it finds without asking.

   `safe.directory` is not optional: this SSHes in as root, but the checkout is owned by the
   unprivileged `anya` service user, so a plain `git` command refuses with "detected dubious
   ownership" — the same reason `provision-vm.sh` itself scopes the flag to one invocation rather
   than setting it globally.

   **Rebuild even if you plan no restart.** `lib/build-info.ts` reports `git rev-parse HEAD` for
   the running commit when `ANYA_BUILD_SHA` is unset (it is, on this deployment) — that reads the
   *checkout*, not `dist/`. Pull without rebuild and the log line will claim a commit the actually-
   running bundle doesn't contain, the exact "which build is live" ambiguity that module exists to
   kill. The rebuild itself is cheap — ~1.5s install, well under a second to bundle.

   **If the pulled diff adds a new `deploy/*.service`/`*.timer` file, this routine flow will not
   install it** — step 1 above deliberately skips `provision-vm.sh` specifically because it
   rewrites systemd units every run, which is exactly what a plain code update doesn't need. A new
   unit is the one case that *is* a unit change: either re-run `provision-vm.sh` once (safe,
   idempotent, but does the system-package/unit work this flow otherwise avoids), or copy the new
   file(s) into `/etc/systemd/system/`, substitute `__INSTALL_DIR__`/`__DEPLOY_USER__` by hand, then
   `systemctl daemon-reload && systemctl enable --now <the new unit>`. First hit by
   `anya-pipedream-sync.service`/`.timer` (2026-08-22, alongside `scripts/sync-pipedream-tools.ts`)
   — an existing box that only runs the routine update above will not pick that timer up on its
   own.

2. **Decide whether `anya.service` needs restarting — most changes don't.**

   `anya.service` runs the built `dist/index.js` as one long-lived process; restarting it is the
   only way it picks up new code, and it is also the only user-visible cost here — a real gap in
   message handling in front of whoever is in the chapter group at that moment (~10s, measured).
   Nothing else this deployment runs needs one:

   - `anya-health-check.service` is `Type=oneshot` — every 5-minute tick spawns a **fresh** `tsx`
     process that reads the current checkout directly, no bundling, no stale state to carry
     forward. A change confined to `scripts/health-check.ts` (or code only *it* calls) activates on
     its own next tick with zero restart and zero downtime. Verified directly, 2026-08-21: `git
     pull` + rebuild with `anya.service` left running the whole time, then `pnpm health-check` run
     by hand immediately exercised the new code.
   - The same holds for any other `scripts/*.ts` run by hand or by its own timer/cron
     (`seed-organization.ts`, `mock-whatsapp.ts`, a future migration script) — each is its own
     fresh process per invocation.

   So the actual question is narrower than "did anything change": **does the diff touch behavior a
   currently-running turn exercises** — `agent/`, `transport/`, `identity/`, `tools/`, or a
   `db/`/`config/`/`lib/` code path `src/index.ts` itself calls on every message? If yes, restart.
   If the change is confined to a script that only ever runs in its own fresh process — even one
   that happens to import a shared module like `db/` or `config/`, provided nothing about the
   *existing* call sites `src/index.ts` uses changed — no restart is needed; the new behavior is
   live the moment the pull+build above finishes.

   **When genuinely unsure, restart.** A 10-second gap is cheap and bounded; running stale code
   silently in front of real people is not, and "probably didn't need one" is not a diagnosis
   anyone wants to reconstruct after the fact.

   "Touches a hot-path file" and "changes observable behavior" are not the same question — check
   whether the new code is actually wired to a caller before treating a restart as risky. Confirmed
   by example, 2026-08-21: `resolveQuoteTarget` (outbound reply-quotes, #58) lives in
   `transport/quote-target.ts` and is exercised by its own tests, but has zero call sites in
   `agent/` or `handle-message.ts` — the "should she quote" decision was never wired up. A restart
   that deploys it changes nothing anyone in the group would notice, even though the diff touches
   `transport/zaileys/index.ts`, squarely in the hot-path list above. Grep for the new function/type
   outside its own module and tests before assuming a hot-path touch means a live behavior change.

   If another session or person might also be touching this box, say so before restarting — a
   restart is a real, if brief, outage for whoever is mid-conversation with Anya at that moment,
   and "I'm not in your files" is a different claim from "go ahead and restart production."

3. **If you do restart:**
   ```
   systemctl restart anya.service
   journalctl -u anya.service -f
   ```
   Confirm `leadership acquired` with `commit` matching the sha you just deployed and
   `commitSource: "git"` — if it says anything else, work out why before moving on. Also confirm no
   `lost leadership` / `another instance holds leadership` line in the minute after — see "Local
   state directories" above and `src/db/index.ts`'s own module comment if one appears; it means
   `DATABASE_URL` or the advisory lock, not this restart procedure, went wrong.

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
