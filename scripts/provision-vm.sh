#!/usr/bin/env bash
# Provisions a fresh Ubuntu/Debian VM to run Anya (plan 0005 Phase 7, ADR 0004).
#
# Deliberately provider-agnostic: this is a plain bash script against a plain
# Linux box, not AWS-CLI automation or an AWS-specific IaC tool. ADR 0004's
# concrete target is an AWS t3.small in ap-south-1, but ADR 0003 (Hetzner
# CX23) stays the documented fallback, and nothing here should need to change
# to run on either — or on a chapter-owned box later (plan 0005 Phase 7's own
# open question on account ownership). The only two inputs this script cares
# about are "a Debian-family Linux with sudo" and "a git remote it can clone."
#
# Idempotent: safe to re-run on a box that's already been provisioned once —
# every step either checks first or uses an install method that's already a
# no-op on a match (apt install already-installed, git pull vs clone, systemctl
# enable already-enabled).
#
# Usage: sudo ./provision-vm.sh <git-remote-url> [branch]
#   Does NOT create or edit .env — that's a manual, deliberately-out-of-band
#   step (see agents/workflows/vm-deployment.md). A provisioning script that
#   could silently write secrets to disk from its own arguments would be a
#   worse failure mode than one extra manual step.

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root (sudo ./provision-vm.sh ...) — installs system packages and a systemd unit." >&2
  exit 1
fi

REPO_URL="${1:?Usage: provision-vm.sh <git-remote-url> [branch]}"
BRANCH="${2:-main}"
DEPLOY_USER="${ANYA_DEPLOY_USER:-anya}"
INSTALL_DIR="/opt/anya"
NODE_MAJOR="24"
# Pinned, for the same reason the Dockerfile pins it (Greptile P2, review
# 2026-08-15): an unpinned `npm install -g` would silently install a different
# CLI release on every re-provision of the identical commit, with nothing in
# the repo to explain a resulting behaviour change. Keep this in lockstep with
# the Dockerfile's own `@anthropic-ai/claude-code@` pin — the container path
# and the VM path should never disagree about which CLI this codebase was
# verified against.
CLAUDE_CLI_VERSION="2.1.233"

# Set for every `claude` invocation this script makes, matching what
# deploy/anya.service and the Dockerfile already set for their own. Without it
# the root-run calls below can autoupdate the global install off CLAUDE_CLI_VERSION
# between runs, which is exactly what the pin exists to prevent.
export DISABLE_AUTOUPDATER=1

# Reads one value out of .env *through Node*, i.e. through the exact parser the
# app itself uses (`node --env-file` and `process.loadEnvFile` share it). Every
# previous version of this script picked values apart with
# grep|tail|cut|tr|xargs, which is not a .env parser and disagreed with the app
# in at least five verified ways: an inline `# comment` survived into the value,
# a CRLF file kept its trailing CR, `tr -d "\"'"` deleted quotes appearing
# anywhere rather than only as delimiters, xargs collapsed internal whitespace
# and ate backslashes, and a value ending in a backslash made xargs abort — which
# `|| true` then swallowed into "the key is blank". Each of those makes
# provisioning act on a *different* value than the running service reads, which
# is the whole class of bug this gate exists to prevent.
#
# Only reachable after step 2 has installed Node, which is why this is a
# function and not evaluated here.
#
# `env -i` is load-bearing, and its absence was a real fail-open. Node's
# `process.loadEnvFile` only FILLS GAPS — it never overrides a key already
# present in process.env. Verified on node v24.14.0: with `.env` containing
# `ANTHROPIC_API_KEY=` and the shell exporting `ANTHROPIC_API_KEY=sk-ambient`,
# the un-scrubbed form returns `sk-ambient` and the scrubbed one returns empty.
# So an ambient variable in the provisioning shell (`sudo -E`, a key in root's
# .profile, /etc/environment via pam_env, an `env_keep` entry) silently beat the
# file, and the readiness gate below then judged a value the systemd service
# will never see — it starts with a clean environment and `--env-file=.env`.
# That inverted the gate's own "every branch fails CLOSED" contract: it took the
# reassuring WARNING branch and enabled the units on precisely the box that
# cannot boot. The grep this function replaced could not be fooled this way,
# because it read the file and nothing else — so the rewrite was a regression on
# this one axis while fixing five others, and needs both halves to be correct.
#
# `command -v node` rather than a bare `node`, because `env -i` clears PATH too.
env_value() {
  env -i "$(command -v node)" -e '
    try { process.loadEnvFile(process.argv[1]); } catch { /* no .env yet */ }
    process.stdout.write(process.env[process.argv[2]] ?? "");
  ' "$INSTALL_DIR/.env" "$1"
}

echo "==> Provisioning for user '$DEPLOY_USER', repo at $INSTALL_DIR"

# 1. Dedicated, unprivileged service account. Anya's process should never run
#    as root — a compromised Claude CLI subprocess (shell/exec is planned,
#    not yet built, but the browser primitive already runs real automation)
#    has no reason to hold more than this one directory's permissions.
if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
  echo "==> Creating service user '$DEPLOY_USER'"
  useradd --system --create-home --shell /usr/sbin/nologin "$DEPLOY_USER"
else
  echo "==> Service user '$DEPLOY_USER' already exists"
fi

# 2. Node 24 via NodeSource — matches package.json's engines field exactly
#    rather than whatever the distro's own repos happen to carry.
if ! command -v node >/dev/null 2>&1 || [ "$(node --version | grep -oE '^v[0-9]+' | tr -d v)" -lt "$NODE_MAJOR" ]; then
  echo "==> Installing Node $NODE_MAJOR"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
else
  echo "==> Node $(node --version) already present"
fi

# 3. pnpm via corepack, which ships with Node — pinned version resolved
#    *after* step 5 updates the checkout (see the "Re-resolve" comment
#    there), not here. Found in review 2026-08-15: resolving it here, before
#    the checkout is updated, read whatever pinned version the *previous*
#    commit happened to have on a rerun against an already-provisioned box —
#    a real bug (`packageManager` bumped upstream, box re-provisioned,
#    ends up on the stale pre-reset version) this script's own idempotency
#    claim didn't actually hold for. Nothing between here and step 5 needs
#    `PNPM_VERSION`, so there was nothing to lose by moving the one real
#    resolution point later instead of keeping two (an early one and a
#    "fallback" that only ever fired on a fresh clone).
echo "==> Enabling corepack / pnpm"
corepack enable

# 4. The Claude Code CLI, system-wide. Anya's main conversation runs through
#    this binary whenever a real subscription is usable (agent/rocky/index.ts's
#    resolveDefaultProvider prefers the `claude-cli` provider over billing
#    ANTHROPIC_API_KEY), so on a deployment with no API key set it is not
#    optional tooling — it is the only way the process can reply at all, and
#    its absence is a boot-time throw (NoUsableClaudeProviderError).
#
#    Installed globally via npm, NOT via the per-user native installer
#    (`claude.ai/install.sh`), which lands the binary in the *invoking user's*
#    ~/.local/bin. Two reasons that would not work here: the service runs as
#    the unprivileged $DEPLOY_USER, which cannot read another account's home;
#    and vendor/rocky-proxy/claude-cli/src/provider.ts invokes the binary by
#    bare name (`run('claude', ['--version'])`), resolved from PATH — under
#    systemd that is the minimal default PATH, with no ~/.local/bin on it.
#    NodeSource's npm puts the global symlink in /usr/bin, which is on that
#    minimal PATH for every user including a `nologin` service account.
#
#    DISABLE_AUTOUPDATER=1 is exported once, near the top, rather than only set
#    in deploy/anya.service and the Dockerfile. `npm install -g` puts the CLI in
#    root-writable /usr/lib/node_modules, so the root-run `claude` calls in this
#    script could move the box off the pin the same script just installed — and
#    then the `!=` below would drag it back on the next run, oscillating between
#    two versions with nothing in the journal to explain the behaviour change.
#    Not hypothetical: the machine this was developed on already reports 2.1.238
#    against a pin of 2.1.233.
#
#    `sort -V` rather than `!=`, so a NEWER CLI is left alone instead of being
#    silently downgraded and re-downloaded (~310 MB) on a box where nothing
#    changed. Only an older-or-missing one triggers an install.
INSTALLED_CLAUDE_CLI="$(claude --version 2>/dev/null | grep -oE '^[0-9]+\.[0-9]+\.[0-9]+' || true)"
if [ -z "$INSTALLED_CLAUDE_CLI" ] ||
   [ "$(printf '%s\n%s\n' "$CLAUDE_CLI_VERSION" "$INSTALLED_CLAUDE_CLI" | sort -V | head -1)" != "$CLAUDE_CLI_VERSION" ]; then
  echo "==> Installing Claude Code CLI $CLAUDE_CLI_VERSION (found: ${INSTALLED_CLAUDE_CLI:-none})"
  npm install -g "@anthropic-ai/claude-code@${CLAUDE_CLI_VERSION}"
else
  echo "==> Claude Code CLI $CLAUDE_CLI_VERSION already present"
fi

#    The CLI's own sandbox dependencies, and they are not optional on this
#    deployment. agent/exec-sandbox.ts builds every `use_shell` turn's settings
#    with `failIfUnavailable: true` — a deliberate refusal to run a command
#    unsandboxed rather than silently weaken the promise `use_shell` makes — and
#    `network: { tlsTerminate: {} }`, which needs a proxy. So a host missing
#    these does not degrade, it refuses the session outright, and the CLI's
#    error arrives inside the model backend where Anya can only report
#    "result ended with subtype=error".
#
#    That is not hypothetical: it is how the first real deployment failed
#    (2026-08-21). Group turns worked and every DM failed, because the organiser
#    DM bypass grants the full capability set including use_shell, and this box
#    had bubblewrap but not socat. Installed unconditionally rather than gated
#    behind a switch the way Chromium is: use_shell is a per-turn *capability*,
#    not an env flag, so there is nothing to read here to predict whether a
#    given turn will need it — and unlike Chromium's ~650 MB these are a few
#    hundred kilobytes.
#
#    `apt-get update` first, and it is not redundant. The only other thing that
#    refreshes apt lists in this script is NodeSource's setup_24.x, which runs
#    ONLY inside step 2's `if ! command -v node` branch — so on a re-run, or on
#    an image that already ships Node >= 24, this install would hit whatever
#    /var/lib/apt/lists happens to hold. On a minimal image with pruned lists
#    that is `E: Unable to locate package bubblewrap`; on stale lists it is a
#    404 on a rotated version. `-qq` hides the detail and `set -e` then aborts
#    provisioning here, before the repo is even cloned.
echo "==> Installing Claude CLI sandbox dependencies (bubblewrap, socat)"
DEBIAN_FRONTEND=noninteractive apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bubblewrap socat

#    Presence is not operability, and this is the difference that cost a day.
#    Ubuntu 24.04+ sets kernel.apparmor_restrict_unprivileged_userns=1, which
#    permits unshare(CLONE_NEWUSER) but STRIPS CAPABILITIES from the resulting
#    namespace (Anthropic's own sandbox-runtime documents this for the very
#    sandbox Claude Code uses here). ADR 0004 targets a fresh AWS ap-south-1
#    instance, where 24.04 is the default LTS image — so `command -v bwrap`
#    succeeds, provisioning exits 0, and every use_shell turn still refuses with
#    the same opaque `result ended with subtype=error`, because
#    agent/exec-sandbox.ts sets failIfUnavailable: true rather than degrading.
#
#    A warning rather than a hard stop: use_shell is one capability among many,
#    and a box that cannot sandbox a shell command is still a perfectly working
#    Anya for every other turn. Blocking the whole deployment on it would be the
#    wrong trade — but so is saying nothing, which is what happened last time.
if ! sudo -u "$DEPLOY_USER" bwrap --ro-bind / / --unshare-all true 2>/dev/null; then
  echo "==> WARNING: bwrap is installed but cannot create a usable namespace as $DEPLOY_USER."
  echo "    Every 'use_shell' turn will refuse with 'result ended with subtype=error';"
  echo "    all other turns are unaffected. On Ubuntu 24.04+ the usual cause is"
  echo "    kernel.apparmor_restrict_unprivileged_userns=1 stripping capabilities"
  echo "    from the new namespace. Check with:"
  echo "      sysctl kernel.apparmor_restrict_unprivileged_userns"
fi

# 5. Clone or update the repo.
#
#    `-c safe.directory` on the update path is load-bearing, not defensive
#    boilerplate (found on the first real run of the runbook, 2026-08-19): these
#    git commands run as root because creating $INSTALL_DIR under /opt requires
#    it and any clone credential belongs to root, but the line below hands the
#    whole checkout to $DEPLOY_USER — so from the second run onward git sees a
#    repository owned by somebody else, refuses with "detected dubious
#    ownership", and exits 128. That made every re-run fail here, breaking the
#    idempotency this script's own header promises, on the *first* step where a
#    re-run diverges from a fresh box. Scoped to this one invocation rather than
#    written into a global config: the exception should last exactly as long as
#    the command that needs it.
if [ -d "$INSTALL_DIR/.git" ]; then
  echo "==> $INSTALL_DIR already a git checkout — fetching and resetting to $BRANCH"
  git -c safe.directory="$INSTALL_DIR" -C "$INSTALL_DIR" fetch origin "$BRANCH"
  git -c safe.directory="$INSTALL_DIR" -C "$INSTALL_DIR" checkout "$BRANCH"
  git -c safe.directory="$INSTALL_DIR" -C "$INSTALL_DIR" reset --hard "origin/$BRANCH"
else
  echo "==> Cloning $REPO_URL into $INSTALL_DIR"
  git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi
chown -R "$DEPLOY_USER":"$DEPLOY_USER" "$INSTALL_DIR"

# Resolve pnpm's pinned version now that package.json is actually present
# (post-checkout, so a rerun against an already-provisioned box picks up a
# version bump on `main` instead of whatever was pinned before this run's
# reset) — the single resolution point, unconditional, no earlier fallback
# guard needed since nothing sets PNPM_VERSION before this line anymore.
PNPM_VERSION="$(node -p "require('$INSTALL_DIR/package.json').packageManager" | cut -d@ -f2)"
corepack prepare "pnpm@${PNPM_VERSION}" --activate

# 6. Install dependencies and build, as the service user (never root — same
#    reasoning as step 1, and npm/pnpm lifecycle scripts run arbitrary code).
echo "==> Installing dependencies and building"
sudo -u "$DEPLOY_USER" bash -c "cd '$INSTALL_DIR' && pnpm install --frozen-lockfile && pnpm build"

# 7. .env must already exist by this point — copy .env.example, fill it in by
#    hand, then re-run this script (steps above are idempotent) or continue
#    straight to systemd setup. Refusing to proceed past this point without
#    one is deliberate: a systemd unit that starts against a missing .env
#    fails immediately and loudly (see config/index.ts's own required-field
#    validation), which is the right failure mode, not a silent partial boot.
if [ ! -f "$INSTALL_DIR/.env" ]; then
  cat >&2 <<EOF

==> STOP: no .env at $INSTALL_DIR/.env yet.
Copy $INSTALL_DIR/.env.example to $INSTALL_DIR/.env, fill in every value per
agents/workflows/vm-deployment.md, chown it to $DEPLOY_USER, chmod 600 it,
then re-run this script (safe to re-run — every step above is idempotent) or
run the remaining systemd setup by hand per that runbook.
EOF
  exit 2
fi
chown "$DEPLOY_USER":"$DEPLOY_USER" "$INSTALL_DIR/.env"
chmod 600 "$INSTALL_DIR/.env"

# 8. Local state directories. Whether the Claude config one actually holds a
#    login is checked at the very end, in step 12.
#
#    deploy/anya.service runs under ProtectSystem=strict with three
#    ReadWritePaths, and systemd refuses to start a unit whose ReadWritePaths
#    name a path that does not exist — it fails setting up the mount namespace,
#    which surfaces as a unit that never starts and an error mentioning
#    namespacing rather than anything about Anya. Nothing else creates these:
#    .wa-session and .anya-workspaces are gitignored (they are runtime state,
#    correctly absent from the checkout), and the app cannot create them itself
#    because the parent directory is read-only by the time it runs. So
#    provisioning has to, before the unit is ever started.
#
#    These three paths are hardcoded here to match the unit's own
#    ReadWritePaths literally, not read from .env. WHATSAPP_SESSION_DIR is
#    nominally configurable, but the unit whitelists the default `.wa-session`
#    by name — changing one without the other yields a read-only session dir at
#    runtime, so the coupling is real and belongs stated rather than papered
#    over with a lookup that would hide it.
echo "==> Ensuring local state directories"
for state_dir in .wa-session .anya-workspaces .anya-claude-config; do
  mkdir -p "$INSTALL_DIR/$state_dir"
  chown -R "$DEPLOY_USER":"$DEPLOY_USER" "$INSTALL_DIR/$state_dir"
  chmod 700 "$INSTALL_DIR/$state_dir"
done

# 9. Real Chromium for the browser primitive, only if it's actually enabled —
#    matches config/index.ts's own "not configured means the tool doesn't
#    exist this turn" posture; installing an unused browser binary on every
#    box regardless would be real disk/bandwidth spent on nothing.
#    Split into two invocations, deliberately, because the single
#    `--with-deps` form cannot work here (verified on a real box 2026-08-20):
#
#      - `--with-deps` installs OS packages with apt, so it needs root. Run as
#        $DEPLOY_USER it gets as far as "Switching to root user to install
#        dependencies..." and then dies on `sudo: a password is required`,
#        since a --system service account is deliberately not in sudoers.
#      - The browser download itself must NOT be root, because Playwright
#        caches browsers under the *invoking* user's $HOME
#        (~/.cache/ms-playwright). A root-owned copy in /root/.cache is
#        unreadable to the service, so the launch would fail at runtime with a
#        missing-executable error long after provisioning reported success.
#
#    So: deps as root, browser as the service user. Reading the cached browser
#    back at runtime is fine even though ProtectSystem=strict leaves that path
#    read-only — execution only needs read, and a headless launch under the
#    real unit's sandbox was verified end to end.
if [ "$(env_value ANYA_BROWSER_ENABLED)" = "true" ]; then
  echo "==> ANYA_BROWSER_ENABLED=true — installing Playwright's Chromium"
  # OS deps as root (apt), browser as the service user. See the comment above.
  #
  # The stamp file makes the apt half idempotent. `playwright install-deps`
  # re-runs 33 apt packages on every provisioning run otherwise, which is
  # minutes of network for a no-op; keyed on the CLI-independent thing that
  # would actually change it, the installed playwright version.
  pw_version="$(node -p "require('$INSTALL_DIR/node_modules/playwright/package.json').version" 2>/dev/null || echo unknown)"
  stamp="$INSTALL_DIR/.anya-workspaces/.playwright-deps-$pw_version"
  if [ -f "$stamp" ]; then
    echo "==> Playwright OS deps already installed for playwright $pw_version"
  else
    ( cd "$INSTALL_DIR" && npx --yes playwright install-deps chromium )
    : > "$stamp"
    chown "$DEPLOY_USER":"$DEPLOY_USER" "$stamp"
  fi
  echo "==> Downloading Chromium as '$DEPLOY_USER' (Playwright caches per-\$HOME)"
  sudo -u "$DEPLOY_USER" bash -c "cd '$INSTALL_DIR' && npx --yes playwright install chromium"
else
  echo "==> Browser primitive not enabled — skipping Chromium install"
fi

# 10. Run pending migrations against the external Postgres (Neon) — ADR 0004
#    constraint 1: nothing irreplaceable lives on this instance, Postgres is
#    the one thing that already isn't.
echo "==> Running database migrations"
sudo -u "$DEPLOY_USER" bash -c "cd '$INSTALL_DIR' && pnpm db:migrate"

# 11. systemd units. deploy/*.service and deploy/*.timer in the repo are the
#    source of truth; copying them on every provisioning run keeps the
#    installed units from silently drifting from what's checked in.
echo "==> Installing systemd units"
for unit in anya.service anya-health-check.service anya-health-check.timer \
            anya-watchdog.service anya-watchdog.timer \
            anya-pipedream-sync.service anya-pipedream-sync.timer; do
  cp "$INSTALL_DIR/deploy/$unit" "/etc/systemd/system/$unit"
  sed -i "s|__INSTALL_DIR__|$INSTALL_DIR|g; s|__DEPLOY_USER__|$DEPLOY_USER|g" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
# Deliberately NOT enabled here — see step 12. An enabled unit starts at boot,
# and a box the readiness gate is about to reject would then crash-loop into a
# permanent failed state on the next reboot, with `systemctl status` reporting
# the start limit rather than the missing login that actually caused it. The
# earlier claim that "enabled-but-not-started units are harmless in the
# meantime" was simply wrong.

# 12. Readiness gate, then enable the units. Nothing below is optional: this is
#    the point at which the box either can run Anya or provably cannot.
#
#    Last on purpose. This is the one thing provisioning cannot do for the
#    operator, so blocking the apt/npm/migration work behind it would mean an
#    interactive detour mid-run and a second full pass afterwards.
#
#    Every branch here fails CLOSED. The previous version failed *open* in the
#    two states an operator most plausibly arrives in — `ANTHROPIC_API_KEY=""`
#    matched a `.+` grep and produced a reassuring warning for a value the app
#    reads as empty, and the whole gate was wrapped in a check that
#    .env.example ships blank, so following the runbook skipped it entirely.
#    Both exited 0 and handed over a box that crash-loops at boot.
CLAUDE_CONFIG_DIR_VALUE="$(env_value ANYA_CLAUDE_CONFIG_DIR)"
ANTHROPIC_API_KEY_VALUE="$(env_value ANTHROPIC_API_KEY)"
EXPECTED_CLAUDE_CONFIG="$INSTALL_DIR/.anya-claude-config"

#    The path is validated against one literal, not merely resolved. Two
#    reasons, and the second is the sharper one:
#
#      - deploy/anya.service's ReadWritePaths are three hardcoded literals and
#        ProtectSystem=strict makes everything else read-only, so any other
#        directory is a config the unit cannot support — and the gate would
#        cheerfully green-light it after the operator logged in exactly where
#        the STOP message told them to.
#      - the mkdir/chown/chmod below run as root on whatever this resolves to.
#        `ANYA_CLAUDE_CONFIG_DIR=/` resolved to `/`, and `chown -R` on that is
#        not a configuration mistake, it is an outage.
#    Normalised with `realpath -m` before comparing, which keeps the property
#    above (`/` still resolves to `/` and is still refused) while no longer
#    rejecting spellings that are the same directory. Without it, raw string
#    equality refused `./.anya-claude-config` — the form AGENTS.md and
#    agents/workflows/local-docker.md both instruct operators to use — plus any
#    trailing slash or `//`, with a STOP naming two paths that differ by `/.`
#    and printing the value the operator believes they already set. `-m` so it
#    works before the directory exists.
case "$CLAUDE_CONFIG_DIR_VALUE" in
  "")                        CLAUDE_CONFIG_ABS="" ;;
  /*)                        CLAUDE_CONFIG_ABS="$(realpath -m "$CLAUDE_CONFIG_DIR_VALUE")" ;;
  *)                         CLAUDE_CONFIG_ABS="$(realpath -m "$INSTALL_DIR/$CLAUDE_CONFIG_DIR_VALUE")" ;;
esac
EXPECTED_CLAUDE_CONFIG="$(realpath -m "$EXPECTED_CLAUDE_CONFIG")"

if [ -n "$CLAUDE_CONFIG_ABS" ] && [ "$CLAUDE_CONFIG_ABS" != "$EXPECTED_CLAUDE_CONFIG" ]; then
  cat >&2 <<EOF

==> STOP: ANYA_CLAUDE_CONFIG_DIR resolves to
      $CLAUDE_CONFIG_ABS
    but deploy/anya.service can only ever write to
      $EXPECTED_CLAUDE_CONFIG
    because ProtectSystem=strict makes every other path read-only and that
    unit's ReadWritePaths are three literals. A login placed anywhere else
    would satisfy this gate and then fail on the first real turn.

    Set ANYA_CLAUDE_CONFIG_DIR=$EXPECTED_CLAUDE_CONFIG (or the relative
    .anya-claude-config) and re-run.
EOF
  exit 4
fi

if [ -z "$CLAUDE_CONFIG_ABS" ]; then
  if [ -n "$ANTHROPIC_API_KEY_VALUE" ]; then
    echo "==> WARNING: ANYA_CLAUDE_CONFIG_DIR is blank, so the claude CLI would use"
    echo "    \$HOME/.claude — read-only under the unit's ProtectSystem=strict. This"
    echo "    deployment will fall back to ANTHROPIC_API_KEY and bill API credits."
  else
    cat >&2 <<EOF

==> STOP: ANYA_CLAUDE_CONFIG_DIR is blank and ANTHROPIC_API_KEY is blank.
.env.example describes the first as optional, which is true in general and false
on this deployment shape: the unit runs under ProtectSystem=strict, so the CLI's
default \$HOME/.claude is read-only at runtime and there is nowhere for a session
to live. With no API key either, resolveDefaultProvider throws
NoUsableClaudeProviderError at boot.

  1. Set ANYA_CLAUDE_CONFIG_DIR=$EXPECTED_CLAUDE_CONFIG in $INSTALL_DIR/.env
  2. sudo -u $DEPLOY_USER env CLAUDE_CONFIG_DIR=$EXPECTED_CLAUDE_CONFIG claude auth login
  3. re-run this script (every step above is idempotent)
EOF
    exit 3
  fi
else
  echo "==> Ensuring Claude config dir $CLAUDE_CONFIG_ABS"
  mkdir -p "$CLAUDE_CONFIG_ABS"
  chown -R "$DEPLOY_USER":"$DEPLOY_USER" "$CLAUDE_CONFIG_ABS"
  chmod 700 "$CLAUDE_CONFIG_ABS"

  #    Parsed from `--json`'s `loggedIn` rather than trusted to the exit status:
  #    verified against CLI 2.1.234, bare `claude auth status` exits 1 when
  #    logged out (usable) but `--json` exits 0 either way and prints
  #    `"loggedIn": false` in the body. The obvious check against `--json`
  #    would pass on a logged-out box.
  CLAUDE_AUTH_JSON="$(sudo -u "$DEPLOY_USER" env "CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_ABS" \
    claude auth status --json 2>/dev/null || true)"
  if printf '%s' "$CLAUDE_AUTH_JSON" | grep -qE '"loggedIn"[[:space:]]*:[[:space:]]*true'; then
    echo "==> Claude CLI is authenticated against $CLAUDE_CONFIG_ABS"
  elif [ -n "$ANTHROPIC_API_KEY_VALUE" ]; then
    echo "==> WARNING: no claude-cli login in $CLAUDE_CONFIG_ABS — this deployment"
    echo "    will fall back to the ANTHROPIC_API_KEY provider and bill API credits."
  else
    cat >&2 <<EOF

==> STOP: no claude-cli login in $CLAUDE_CONFIG_ABS, and ANTHROPIC_API_KEY is blank.
resolveDefaultProvider (src/agent/rocky/index.ts) throws NoUsableClaudeProviderError
at boot in exactly this state, so anya.service would crash-loop. Log in once, as
the service user, against that same directory:

  sudo -u $DEPLOY_USER env CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_ABS claude auth login

then re-run this script (safe to re-run — every step above is idempotent).
EOF
    exit 3
  fi
fi

#    Only now. Enabling earlier meant a box this gate had just rejected would
#    still auto-start on the next reboot, crash-loop, and hit the (now
#    effective) start limit — leaving `systemctl status` blaming the rate
#    limiter for a missing login.
echo "==> Enabling units"
systemctl enable anya.service anya-health-check.timer anya-watchdog.timer anya-pipedream-sync.timer

#    A re-provision of a LIVE box has to restart, and nothing here used to.
#    `git reset --hard` + `pnpm build` replace dist/index.js on disk, but the
#    running Node process already holds the old module graph; `daemon-reload`
#    explicitly does not restart running services; and `systemctl start` on an
#    already-active unit exits 0 and does nothing. So the documented redeploy
#    flow ended with "Provisioning complete", a green `systemctl status`, and
#    the previous commit still answering WhatsApp — including, on the first run
#    of this very PR, the new PrivateTmp=yes and relocated StartLimit* that are
#    its whole point.
#
#    `try-restart` rather than `restart`: restart only what is already running,
#    so a fresh box is still started deliberately by the operator (below) after
#    they have read the pairing instructions, rather than racing into a WhatsApp
#    login nobody is watching.
echo "==> Restarting any already-running units so the new build takes effect"
systemctl try-restart anya.service anya-health-check.timer anya-watchdog.timer anya-pipedream-sync.timer

cat <<EOF

==> Provisioning complete.
Next: cd "$INSTALL_DIR" && sudo -u $DEPLOY_USER pnpm run health-check
Then: systemctl start anya.service anya-health-check.timer anya-watchdog.timer anya-pipedream-sync.timer
      (already-running units were restarted above; this is for a first boot)
Then: journalctl -u anya.service -f              (watch for the WhatsApp pairing code)

See agents/workflows/vm-deployment.md for first-boot pairing and verification.
EOF
