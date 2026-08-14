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
#    *after* step 4 updates the checkout (see the "Re-resolve" comment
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

# 4. Clone or update the repo.
if [ -d "$INSTALL_DIR/.git" ]; then
  echo "==> $INSTALL_DIR already a git checkout — fetching and resetting to $BRANCH"
  git -C "$INSTALL_DIR" fetch origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout "$BRANCH"
  git -C "$INSTALL_DIR" reset --hard "origin/$BRANCH"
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

# 5. Install dependencies and build, as the service user (never root — same
#    reasoning as step 1, and npm/pnpm lifecycle scripts run arbitrary code).
echo "==> Installing dependencies and building"
sudo -u "$DEPLOY_USER" bash -c "cd '$INSTALL_DIR' && pnpm install --frozen-lockfile && pnpm build"

# 6. .env must already exist by this point — copy .env.example, fill it in by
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

# 7. Real Chromium for the browser primitive, only if it's actually enabled —
#    matches config/index.ts's own "not configured means the tool doesn't
#    exist this turn" posture; installing an unused browser binary on every
#    box regardless would be real disk/bandwidth spent on nothing.
if grep -qE '^ANYA_BROWSER_ENABLED=true' "$INSTALL_DIR/.env" 2>/dev/null; then
  echo "==> ANYA_BROWSER_ENABLED=true — installing Playwright's Chromium"
  sudo -u "$DEPLOY_USER" bash -c "cd '$INSTALL_DIR' && npx playwright install --with-deps chromium"
else
  echo "==> Browser primitive not enabled — skipping Chromium install"
fi

# 8. Run pending migrations against the external Postgres (Neon) — ADR 0004
#    constraint 1: nothing irreplaceable lives on this instance, Postgres is
#    the one thing that already isn't.
echo "==> Running database migrations"
sudo -u "$DEPLOY_USER" bash -c "cd '$INSTALL_DIR' && pnpm db:migrate"

# 9. systemd units. deploy/*.service and deploy/*.timer in the repo are the
#    source of truth; copying them on every provisioning run keeps the
#    installed units from silently drifting from what's checked in.
echo "==> Installing systemd units"
for unit in anya.service anya-health-check.service anya-health-check.timer; do
  cp "$INSTALL_DIR/deploy/$unit" "/etc/systemd/system/$unit"
  sed -i "s|__INSTALL_DIR__|$INSTALL_DIR|g; s|__DEPLOY_USER__|$DEPLOY_USER|g" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl enable anya.service anya-health-check.timer

cat <<EOF

==> Provisioning complete.
Next: pnpm --dir "$INSTALL_DIR" run health-check  (sanity check before first start)
Then: systemctl start anya.service anya-health-check.timer
Then: journalctl -u anya.service -f              (watch for the WhatsApp pairing code)

See agents/workflows/vm-deployment.md for first-boot pairing and verification.
EOF
