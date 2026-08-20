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
#    claim didn't actually hold for. Nothing between here and step 4 needs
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
INSTALLED_CLAUDE_CLI="$(claude --version 2>/dev/null | grep -oE '^[0-9]+\.[0-9]+\.[0-9]+' || true)"
if [ "$INSTALLED_CLAUDE_CLI" != "$CLAUDE_CLI_VERSION" ]; then
  echo "==> Installing Claude Code CLI $CLAUDE_CLI_VERSION (found: ${INSTALLED_CLAUDE_CLI:-none})"
  npm install -g "@anthropic-ai/claude-code@${CLAUDE_CLI_VERSION}"
else
  echo "==> Claude Code CLI $CLAUDE_CLI_VERSION already present"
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
if grep -qE '^ANYA_BROWSER_ENABLED=true' "$INSTALL_DIR/.env" 2>/dev/null; then
  echo "==> ANYA_BROWSER_ENABLED=true — installing Playwright's Chromium OS deps (root)"
  ( cd "$INSTALL_DIR" && npx --yes playwright install-deps chromium )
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
for unit in anya.service anya-health-check.service anya-health-check.timer; do
  cp "$INSTALL_DIR/deploy/$unit" "/etc/systemd/system/$unit"
  sed -i "s|__INSTALL_DIR__|$INSTALL_DIR|g; s|__DEPLOY_USER__|$DEPLOY_USER|g" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl enable anya.service anya-health-check.timer

# 12. Readiness gate: the Claude config directory needs a *login* in it.
#
#    Deliberately last, after every mechanical step above has completed. This
#    is the one thing provisioning cannot do for the operator, so blocking the
#    apt/npm/migration/systemd work behind it would mean an interactive detour
#    in the middle of an otherwise unattended run, and a second full pass
#    afterwards. Enabled-but-not-started units are harmless in the meantime.
#
#    ANYA_CLAUDE_CONFIG_DIR is documented as optional in .env.example,
#    but on THIS deployment shape it is effectively mandatory: deploy/anya.service
#    runs under ProtectSystem=strict, which leaves the whole filesystem
#    read-only except its three ReadWritePaths — so $DEPLOY_USER's own $HOME is
#    read-only at runtime and a CLI writing to the default ~/.claude cannot
#    work. The unit already whitelists $INSTALL_DIR/.anya-claude-config for
#    exactly this; pointing ANYA_CLAUDE_CONFIG_DIR at it is what makes the
#    whitelist meaningful.
#
#    The auth check runs `claude auth status` against that exact directory,
#    because that is precisely what isClaudeCliUsable does at boot (and the
#    2026-08-15 fix in its doc comment exists because an earlier version
#    checked a *different* directory than a real turn used, passed, and then
#    failed every turn). Checking the same thing here turns that into a
#    provisioning-time stop with instructions, rather than a crash-loop the
#    operator has to read journalctl to understand.
#
#    Parsed from `--json`'s `loggedIn`, deliberately, rather than trusted to
#    the exit status: verified against CLI 2.1.234, bare `claude auth status`
#    exits 1 when logged out (usable) but `claude auth status --json` exits **0**
#    either way, printing `"loggedIn": false` in the body. A check written the
#    obvious way against `--json` would therefore pass on a logged-out box and
#    hand the operator the exact crash-loop this gate exists to prevent.
CLAUDE_CONFIG_DIR_VALUE="$(grep -E '^ANYA_CLAUDE_CONFIG_DIR=' "$INSTALL_DIR/.env" | tail -1 | cut -d= -f2- | tr -d "\"'" | xargs || true)"
if [ -n "$CLAUDE_CONFIG_DIR_VALUE" ]; then
  case "$CLAUDE_CONFIG_DIR_VALUE" in
    /*) CLAUDE_CONFIG_ABS="$CLAUDE_CONFIG_DIR_VALUE" ;;
    *)  CLAUDE_CONFIG_ABS="$INSTALL_DIR/$CLAUDE_CONFIG_DIR_VALUE" ;;
  esac
  echo "==> Ensuring Claude config dir $CLAUDE_CONFIG_ABS"
  mkdir -p "$CLAUDE_CONFIG_ABS"
  chown -R "$DEPLOY_USER":"$DEPLOY_USER" "$CLAUDE_CONFIG_ABS"
  chmod 700 "$CLAUDE_CONFIG_ABS"

  CLAUDE_AUTH_JSON="$(sudo -u "$DEPLOY_USER" env "CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_ABS" \
    claude auth status --json 2>/dev/null || true)"
  if printf '%s' "$CLAUDE_AUTH_JSON" | grep -qE '"loggedIn"[[:space:]]*:[[:space:]]*true'; then
    echo "==> Claude CLI is authenticated against $CLAUDE_CONFIG_ABS"
  elif grep -qE '^ANTHROPIC_API_KEY=.+' "$INSTALL_DIR/.env" 2>/dev/null; then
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
else
  echo "==> WARNING: ANYA_CLAUDE_CONFIG_DIR is blank in .env."
  echo "    The claude CLI will use \$HOME/.claude, which anya.service's"
  echo "    ProtectSystem=strict makes read-only at runtime. Set it to"
  echo "    $INSTALL_DIR/.anya-claude-config (already in the unit's ReadWritePaths)."
fi

cat <<EOF

==> Provisioning complete.
Next: pnpm --dir "$INSTALL_DIR" run health-check  (sanity check before first start)
Then: systemctl start anya.service anya-health-check.timer
Then: journalctl -u anya.service -f              (watch for the WhatsApp pairing code)

See agents/workflows/vm-deployment.md for first-boot pairing and verification.
EOF
