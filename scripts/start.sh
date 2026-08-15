#!/usr/bin/env bash
# Anya's one "just run it" entry point — the same command on your laptop and
# (once provisioned) on the VM. What it actually DOES differs per
# environment, on purpose: locally it drives Docker Compose
# (agents/workflows/local-docker.md); on a provisioned VM it drives the
# existing systemd service (agents/workflows/vm-deployment.md,
# scripts/provision-vm.sh). That split is a deliberate, already-recorded
# architecture decision (ADR 0004) — the VM stays bare-metal systemd, Docker
# is a local-dev convenience only. This script does not blur that line; it
# just gives you one interface (`make start` / `./scripts/start.sh start`)
# over both, so you don't have to remember which commands apply where.
#
# Usage: scripts/start.sh {start|stop|status|logs|restart}
#
# Honest note on "does Docker protect my laptop's files from other people
# who use this machine": no, not meaningfully. Docker isolates the RUNNING
# PROCESS, not the files at rest — .env and .wa-session/ are bind-mounted
# from this host directory either way (see docker-compose.yml), so anyone
# with filesystem access to this same logged-in account can read them
# whether or not the app itself runs in a container. What this script DOES
# do for that: chmod .env to 600 (owner-only), the same real mitigation
# scripts/provision-vm.sh already applies on the VM. If "other people" means
# a genuinely separate macOS user account on this machine, normal Unix
# permissions on your home directory already handle that, Docker or not.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

SYSTEMD_UNIT="/etc/systemd/system/anya.service"

log() { printf '%s\n' "$*"; }
err() { printf 'ERROR: %s\n' "$*" >&2; }

# ── Environment detection ─────────────────────────────────────────────────
# A provisioned VM has the real systemd unit installed by
# scripts/provision-vm.sh; a local dev machine (this laptop) does not, and
# uses Docker Compose instead. Checked once, used by every subcommand below.
is_vm_environment() {
  [ -f "$SYSTEMD_UNIT" ]
}

# ── Local (Docker) preflight ───────────────────────────────────────────────
# Fails fast with a specific, actionable message rather than letting a
# missing prerequisite surface 30 seconds later as a cryptic container crash
# or a `docker: command not found`.
docker_preflight() {
  if [ ! -f "$REPO_ROOT/.env" ]; then
    err ".env not found at $REPO_ROOT/.env"
    log "Copy .env.example to .env and fill in every value (DATABASE_URL at minimum) before starting."
    exit 1
  fi

  # Owner-only. The one real, actionable file-permission hygiene step —
  # see this file's own header note on what this does and doesn't protect
  # against.
  chmod 600 "$REPO_ROOT/.env" 2>/dev/null || true

  if ! grep -qE '^DATABASE_URL=.+' "$REPO_ROOT/.env"; then
    err "DATABASE_URL is not set in .env — Anya cannot boot without a real Postgres connection."
    log "See .env.example's '── Database (Neon) ──' section."
    exit 1
  fi

  if ! command -v docker >/dev/null 2>&1; then
    err "docker is not installed or not on PATH."
    log "Install Docker Desktop (macOS/Windows) or Docker Engine (Linux), then re-run this script."
    exit 1
  fi

  if ! docker info >/dev/null 2>&1; then
    err "Docker is installed but the daemon isn't running or isn't reachable."
    log "Start Docker Desktop (or the docker service), then re-run this script."
    exit 1
  fi

  if ! docker compose version >/dev/null 2>&1; then
    err "docker compose (v2, the 'docker compose' subcommand — not the old standalone docker-compose binary) is not available."
    log "docker-compose.yml uses Compose v2 syntax throughout; Docker Desktop bundles v2 by default."
    exit 1
  fi

  # A second instance racing the same DATABASE_URL's leadership lock isn't
  # fatal (src/index.ts's own advisory lock makes the loser log and
  # exit(1), by design — see docker-compose.yml's own header comment), but
  # it's confusing to hit unannounced, so flag it up front rather than let
  # the container appear to fail mysteriously.
  if pgrep -f "tsx.*src/index\.ts|node.*dist/index\.js" >/dev/null 2>&1; then
    log "NOTE: a local pnpm dev/start process appears to already be running on this host."
    log "      Only one process may hold the Postgres leadership lock — if you start the"
    log "      container too, one of the two will lose that race and exit(1). Stop the"
    log "      other one first if you only want the container running."
  fi
}

# WhatsApp auth mode reminder — printed once, right before boot, so
# whichever flow is about to happen (QR scan vs a typed pairing code) is
# expected rather than a surprise buried in scrolling logs.
print_auth_mode_reminder() {
  local auth_method
  auth_method="$(grep -E '^WHATSAPP_AUTH_METHOD=' "$REPO_ROOT/.env" 2>/dev/null | tail -1 | cut -d= -f2- || true)"
  case "$auth_method" in
    qr)
      log "WHATSAPP_AUTH_METHOD=qr — a scannable QR code will print in the logs below."
      log "On the phone with the dedicated SIM: WhatsApp > Settings > Linked Devices > Link a Device, then scan it."
      log "zaileys caps QR attempts (5 by default) before auth-exhausted — scan promptly once it prints."
      ;;
    pairing)
      log "WHATSAPP_AUTH_METHOD=pairing — an 8-character code will print in the logs below."
      log "On the phone with the dedicated SIM: WhatsApp > Settings > Linked Devices > Link with phone number, then enter it."
      log "See agents/workflows/whatsapp-pairing.md for the full first-pairing runbook."
      ;;
    *)
      log "NOTE: WHATSAPP_AUTH_METHOD in .env is '${auth_method:-<unset>}', expected 'qr' or 'pairing'."
      ;;
  esac
}

docker_start() {
  docker_preflight
  print_auth_mode_reminder
  log ""
  log "Building (only rebuilds what changed) and starting Anya..."
  docker compose build
  docker compose up -d
  log ""
  log "Tailing logs — Ctrl-C to stop watching (the container keeps running)."
  log "Re-run 'scripts/start.sh logs' any time to come back to this."
  docker compose logs -f anya
}

docker_stop() {
  log "Stopping Anya's container (data in .wa-session/, .anya-workspaces/, .anya-claude-config/ is untouched — bind mounts, not volumes)."
  docker compose down
}

docker_status() {
  docker compose ps
}

docker_logs() {
  docker compose logs -f anya
}

docker_restart() {
  log "Restarting — needed to pick up any .env change (Compose does not hot-reload a bind-mounted .env)."
  docker compose restart anya
  docker_logs
}

# ── VM (systemd) path ───────────────────────────────────────────────────────
vm_preflight() {
  if ! command -v systemctl >/dev/null 2>&1; then
    err "systemctl not found, but $SYSTEMD_UNIT exists — this doesn't look like a normal systemd host."
    exit 1
  fi
}

vm_start() {
  vm_preflight
  print_auth_mode_reminder
  log ""
  log "Starting anya.service via systemd..."
  sudo systemctl daemon-reload
  sudo systemctl enable --now anya.service
  log ""
  log "Tailing logs — Ctrl-C to stop watching (the service keeps running)."
  sudo journalctl -u anya.service -f
}

vm_stop() {
  vm_preflight
  sudo systemctl stop anya.service
}

vm_status() {
  vm_preflight
  systemctl status anya.service --no-pager
}

vm_logs() {
  vm_preflight
  sudo journalctl -u anya.service -f
}

vm_restart() {
  vm_preflight
  sudo systemctl restart anya.service
  vm_logs
}

# ── Dispatch ────────────────────────────────────────────────────────────────
subcommand="${1:-start}"

if is_vm_environment; then
  log "Detected a provisioned VM (systemd unit at $SYSTEMD_UNIT) — using systemd, not Docker."
  case "$subcommand" in
    start) vm_start ;;
    stop) vm_stop ;;
    status) vm_status ;;
    logs) vm_logs ;;
    restart) vm_restart ;;
    *) err "Unknown subcommand '$subcommand'. Usage: $0 {start|stop|status|logs|restart}"; exit 1 ;;
  esac
else
  log "No systemd unit found at $SYSTEMD_UNIT — using local Docker Compose."
  log "(If this IS meant to be the provisioned VM, run scripts/provision-vm.sh first.)"
  case "$subcommand" in
    start) docker_start ;;
    stop) docker_stop ;;
    status) docker_status ;;
    logs) docker_logs ;;
    restart) docker_restart ;;
    *) err "Unknown subcommand '$subcommand'. Usage: $0 {start|stop|status|logs|restart}"; exit 1 ;;
  esac
fi
