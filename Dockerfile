# Local-dev / self-hosted container image for Anya.
#
# NOT the production deployment path — the VM runbook
# (agents/workflows/vm-deployment.md) provisions bare metal via systemd,
# deliberately kept as-is (ADR 0004, agents/workflows/vm-deployment.md). This
# image exists so the same app can be run and smoke-tested locally in Docker
# (agents/workflows/local-docker.md) without a Node/pnpm toolchain on the
# host. See that doc for the full runbook, volumes, and known edge cases.
#
# node:*-slim (Debian/glibc), not alpine (musl) — zaileys' dependency chain
# pulls in sharp and the ffmpeg/ffprobe binary installers, which ship
# prebuilt glibc binaries; alpine would need extra libc6-compat shims and
# is not what this project has ever been run against.

FROM node:24-slim AS builder
WORKDIR /app

# Toolchain for any native addon that falls back to a source build (most of
# this dependency graph ships prebuilt binaries, but node-gyp needs these
# present or the fallback fails obscurely instead of just working).
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable

# vendor/ is copied before `pnpm install`: @rocky-proxy/sdk is a `file:`
# dependency (ADR 0010) and pnpm resolves/symlinks it at install time, not
# at build time — installing without it present fails immediately.
COPY package.json pnpm-lock.yaml ./
COPY vendor ./vendor
RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsup.config.ts drizzle.config.ts ./
COPY src ./src
COPY drizzle ./drizzle
COPY scripts ./scripts
RUN pnpm build

FROM node:24-slim AS runtime
WORKDIR /app
RUN corepack enable
ENV NODE_ENV=production

# Which commit this image was built from. No `.git` ships in the runtime
# stage, so `lib/build-info.ts`'s own git fallback cannot work here and this
# build arg is the only way the container can report its own version — which
# is exactly the question that was unanswerable when a fixed read-receipt bug
# looked unfixed for five days. Unset is handled (reported as "unknown"),
# never a build failure; docker-compose.yml passes it automatically.
ARG ANYA_BUILD_SHA=""
ENV ANYA_BUILD_SHA=$ANYA_BUILD_SHA

# The real Claude Code CLI, installed fresh inside this (Linux) image —
# the host's own `claude` binary is a native macOS executable and cannot run
# inside this container at all, so bind-mounting it wouldn't work even if it
# were otherwise a good idea. What DOES need to come from the host is a
# *login*, not the binary: see docker-compose.yml's `.anya-claude-config`
# bind mount and this repo's own `ANYA_CLAUDE_CONFIG_DIR` — pointed at a
# directory that has already been through `CLAUDE_CONFIG_DIR=<dir> claude
# auth login` once, so this container's own `resolveDefaultProvider`
# (agent/rocky/index.ts) can use the real subscription (`claude-cli`
# provider) instead of falling back to ANTHROPIC_API_KEY, matching this
# codebase's explicit "never bill a turn against API credits when a real
# subscription is available" posture. Deliberately **not** the operator's own
# personal/work CLAUDE_CONFIG_DIR (that directory holds that person's entire
# Claude Code history across every project, not just Anya) — a fresh,
# dedicated directory containing nothing but this one login.
#
# Pinned to an exact version (Greptile P2, found in review 2026-08-15) —
# unpinned, `docker compose build` re-run against the identical repo commit
# could silently install a different CLI release each time, with nothing in
# the repo to explain a resulting behavior change. Same precedent this repo
# already sets for `zaileys` in package.json (an exact "4.8.5", the only
# dependency without a caret range): a vendor whose precise version
# behavior something here depends on exactly, not a normal semver-range
# dependency. `2.1.233` is the version verified working against this
# codebase's vendored `vendor/rocky-proxy/claude-cli/` wrapper this session
# (matches the host's own installed CLI exactly) — bump deliberately, as a
# reviewable diff, not implicitly on every rebuild.
# Pinned above, so the CLI must not move underneath that pin. deploy/anya.service
# sets the same variable for the VM path; without it here the two paths disagree
# about whether the installed version is the one the image was built with, which
# is exactly what pinning exists to prevent.
ENV DISABLE_AUTOUPDATER=1
RUN npm install -g @anthropic-ai/claude-code@2.1.233

# The CLI's sandbox dependencies, for the same reason provision-vm.sh installs
# them: src/agent/exec-sandbox.ts builds every `use_shell` turn with
# `failIfUnavailable: true` and `network: { tlsTerminate: {} }`, so a host
# missing bwrap or socat does not degrade — it refuses the session and reports
# only `result ended with subtype=error`.
#
# This image had exactly the bug that was just diagnosed on the VM, and it
# mattered more here than there: scripts/start.sh advertises Docker as the
# safer local mode *specifically* because it would contain the Bash tool, and
# src/identity/organizations/chapter.ts grants `use_shell` on all four tiers —
# so `make start` reproduced the VM's failure inside the environment you would
# use to triage it. Note bwrap's own namespace setup may still be blocked by
# Docker's default seccomp/AppArmor profiles; installing the packages is
# necessary, not sufficient, and the same caveat applies here as on 24.04.
RUN apt-get update && apt-get install -y --no-install-recommends \
      bubblewrap socat \
    && rm -rf /var/lib/apt/lists/*

# Full node_modules (including devDependencies) is copied deliberately, not
# `pnpm prune --prod` — `docker compose exec anya pnpm <script>` (db:migrate,
# seed:org, health-check, backup:workspaces, ...) all shell out through tsx
# and drizzle-kit, both devDependencies. This is a local/ops-convenience
# image, not a minimal production artifact; see local-docker.md for the
# size/correctness trade-off.
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/vendor ./vendor
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/drizzle.config.ts ./
COPY --from=builder /app/tsconfig.json ./
COPY --from=builder /app/scripts ./scripts
COPY package.json ./

# No .env is ever baked into the image (see .dockerignore) — it is
# bind-mounted at run time (docker-compose.yml), the same file used for
# `pnpm dev` and the same `node --env-file=.env` invocation
# deploy/anya.service uses in production, so behaviour doesn't diverge
# between "runs on my machine" and "runs under Docker."
CMD ["node", "--env-file=.env", "dist/index.js"]
