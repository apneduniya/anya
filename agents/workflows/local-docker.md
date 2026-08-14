# Running Anya Locally in Docker

Operational runbook for `Dockerfile` / `docker-compose.yml` (repo root). This is a **local-dev /
self-hosted convenience path only** — it does not replace, and is not required by,
`agents/workflows/vm-deployment.md`, which stays a plain systemd deployment on bare metal per ADR
0004. Nothing in that runbook changes because this file exists. See "What actually changes when
you move to the VM" at the bottom.

Verified directly against this repo, 2026-08-15: `docker build` succeeds, the resulting image boots
and reaches `src/config/index.ts`'s validation (fails loudly and correctly on a missing
`DATABASE_URL`/`WHATSAPP_PHONE_NUMBER`, exactly like running it outside Docker would), and
`docker compose config` resolves the compose file's bind mounts correctly. **Not** run end-to-end
against a real `DATABASE_URL`/WhatsApp pairing as part of writing this doc — doing that from here
would mean live-querying your real Neon database and spending one of WhatsApp's limited pairing
attempts sight-unseen, which isn't this document's call to make. Run the steps below yourself; they
describe exactly what was checked, not a guess layered on top of it.

## Before you start

Same three prerequisites `vm-deployment.md` names, because it's the same application:

- **A dedicated SIM for WhatsApp, never a personal number** (ADR 0002). This matters *more* for
  local testing, not less — see "The double-response risk" below before you pair using the
  chapter's real dedicated number against a local container.
- **A real `.env`**, filled in per `.env.example`. You already have one at the repo root (used for
  `pnpm dev` today) — Docker reuses that exact file, not a separate config.
- **Postgres already reachable** — you told this session you're pointing local Docker straight at
  your real Neon `DATABASE_URL`, not a bundled local Postgres container. That means every migration,
  seed, or turn Anya runs from inside Docker touches the same database `pnpm dev` does. There is no
  extra isolation Docker gives you here — it's the same blast radius as running `pnpm dev` on your
  host, just inside a container.

Docker Desktop (or an equivalent engine) with Compose v2 (`docker compose`, not the old
`docker-compose` v1 binary — the compose file here uses Compose v2 syntax throughout).

## Build and run

```
docker compose build
docker compose up -d
docker compose logs -f anya
```

`docker compose build` runs a two-stage build (`Dockerfile`): stage 1 installs dependencies and
runs `pnpm build` (the exact same `tsup` build `pnpm build` does on your host); stage 2 copies the
built output, `node_modules`, and `vendor/` into a clean `node:24-slim` image. No `.env` is ever
baked into the image — see "Why `.env` is a bind mount, not `ENV`/`env_file`" below.

`docker compose up -d` starts exactly one container. **This is load-bearing, not incidental**:
`src/index.ts` takes a Postgres advisory leader lock at boot, and only one process may hold it. If
you already have `pnpm dev` running on your host pointed at the same `DATABASE_URL`, the container
you just started will lose that race, log `another instance holds leadership; exiting`, and exit
with code 1 — stop one or the other before running both. Same applies in reverse: don't run
`docker compose up` twice, and don't scale this service (`docker compose up --scale anya=2`) — the
second replica is designed to lose and exit, not load-balance.

## First pairing, inside Docker

Identical to `agents/workflows/whatsapp-pairing.md` — Docker changes nothing about how zaileys
pairs, only where the log line shows up:

1. Confirm in `.env`: `WHATSAPP_AUTH_METHOD=pairing`, `WHATSAPP_PHONE_NUMBER=<dedicated SIM digits>`,
   `WHATSAPP_GROUP_JID` left unset on a genuine first pairing.
2. `docker compose up -d && docker compose logs -f anya`, watch for the pairing-code log line.
3. Enter it on the dedicated SIM handset (Linked Devices → Link with phone number), same as the VM
   flow.
4. Watch for `transport: connected`. The resulting session is written to `.wa-session/` on your
   **host** filesystem (bind-mounted, see below) — it survives `docker compose down` and
   `docker compose up` again, exactly like restarting the systemd service does on the VM. It does
   **not** survive `docker compose down -v` if you ever add a `-v` (there are no named volumes here
   to remove, but if you later switch these bind mounts to named volumes, `-v` would delete the
   session) — the bind-mount design in `docker-compose.yml` is deliberately immune to this, since
   `-v` only touches volumes it manages, not host directories.
5. If `WHATSAPP_GROUP_JID` isn't set yet, discovery-mode logging works exactly as documented in
   `whatsapp-pairing.md`'s "Discovery mode" section — copy the `chatId` into `.env`, then
   `docker compose restart anya` to pick it up (compose does **not** hot-reload `.env` on a bind
   mount; a restart re-reads it via the same `--env-file=.env` flag the process starts with).

### The double-response risk (read this before your first real pairing)

WhatsApp allows several linked devices per account. If you pair the **dedicated chapter SIM** to
this local container today, then later pair the *same number* to the VM without first stopping the
local container, you now have two independent Anya processes — one on your laptop, one on the VM —
both connected to the same WhatsApp account, both receiving the same group messages, and both
independently deciding to reply. The Postgres leader lock does **not** prevent this: it stops two
processes racing over the *same* `DATABASE_URL`'s leadership row, but it says nothing about two
*different* WhatsApp linked-device sessions both being live at once. The realistic failure mode is
the chapter group seeing Anya reply twice to everything.

Two ways to avoid this in practice:
- **Preferred for real testing:** don't use the dedicated chapter SIM/number for local Docker at
  all. Use a second test WhatsApp number and a throwaway test group, and keep `.env`'s
  `WHATSAPP_PHONE_NUMBER` pointed at that everywhere you run this locally.
- **If you must use the real number locally** (e.g. to test against real chapter data one time):
  `docker compose down` here *before* pairing on the VM, and don't bring both up at once.

## Running one-off commands inside the container

Every `package.json` script that reads config still works, because `.env` is bind-mounted at
`/app/.env` — the same path `tsx --env-file=.env ...`/`node --env-file=.env ...` already expect:

```
docker compose exec anya pnpm db:migrate
docker compose exec anya pnpm seed:org <path-to-profile.ts>
docker compose exec anya pnpm health-check
docker compose exec anya pnpm backup:workspaces
```

If the container isn't running yet (e.g. you want to migrate before first boot), use `run --rm`
instead of `exec`:

```
docker compose run --rm anya pnpm db:migrate
```

## Verifying end-to-end

Same bar as `vm-deployment.md`'s: send a real message into the configured group or organiser DM,
confirm both the WhatsApp reply and a clean turn in `docker compose logs -f anya`. Type-checking and
`pnpm test` verify code correctness, not that Docker itself is wired correctly — this step is the
one that actually confirms it.

## Why `.env` is a bind mount, not `environment:`/`env_file:`

An earlier, more "Docker-idiomatic" design would set `docker-compose.yml`'s `env_file: .env`
(injecting variables into the container's environment) and drop the `--env-file` flag from the
image's `CMD`. **This repo deliberately does not do that.** Several `package.json` scripts —
`db:migrate` (via `drizzle-kit`'s own bundled dotenv loading), `seed:org`, `health-check`,
`backup:workspaces`, `restore:workspace`, `mock:whatsapp` — hardcode `tsx --env-file=.env` or rely
on a literal file at `./.env` existing in the process's working directory, not on ambient
environment variables. Using `env_file:` alone would make the main process boot fine while every
`docker compose exec anya pnpm <script>` command above failed with `ENOENT` looking for a `.env`
file that was never actually placed in the container. Bind-mounting the real file sidesteps the
inconsistency entirely and keeps one config-loading code path across `pnpm dev`, `pnpm start`
(local, non-Docker), `deploy/anya.service` (the VM), and this container — never a fourth.

## Known gaps and deliberate trade-offs, stated plainly

- **The container runs as root.** `Dockerfile` never adds a `USER` directive. This is an accepted
  local-dev trade-off for bind-mount permission simplicity, not something carried into production —
  the VM path (`scripts/provision-vm.sh`) creates and runs as a dedicated unprivileged `anya` user
  specifically because that separation matters there. Don't reuse this image as-is for anything
  internet-facing beyond your own machine.
- **The image is not size-optimized.** `node_modules` is copied in full (including
  `devDependencies` — `tsx`, `drizzle-kit`, `vitest`, etc.), deliberately, so `docker compose exec
  anya pnpm <script>` keeps working for every ops script in `package.json` without a second,
  narrower toolchain to maintain. If you only ever need the main process and never the one-off
  scripts, a `pnpm prune --prod` stage would shrink this — not done here because it would silently
  break every command in "Running one-off commands" above.
- **The browser primitive (`ANYA_BROWSER_ENABLED=true`) needs Chromium, which this image does not
  install by default** — same "off unless you opted in" posture `scripts/provision-vm.sh` already
  has for the VM. If you need it locally, add to the runtime stage before the final `CMD`:
  ```dockerfile
  RUN npx playwright install --with-deps chromium
  ```
  This pulls in real OS packages via `apt-get` under the hood (`--with-deps`) and meaningfully grows
  the image — only add it if you're actually testing that primitive.
- **`pnpm.onlyBuiltDependencies`** (added to `package.json` alongside this Docker setup) explicitly
  allows `@ffmpeg-installer/*` and `@ffprobe-installer/*`'s install scripts to run. **This was a
  real, pre-existing gap, not a Docker-specific one**: pnpm 10's default policy silently skips a
  dependency's install/postinstall script unless it's been interactively approved
  (`pnpm approve-builds`) or explicitly allow-listed — verified directly against this repo's own
  `node_modules/.modules.yaml` (`ignoredBuilds:` already listed
  `@ffmpeg-installer/darwin-arm64`/`@ffprobe-installer/darwin-arm64` on this machine *before* this
  change). Those two packages' entire job is downloading the platform's `ffmpeg`/`ffprobe` binary in
  their install script — skipped, `baileys` (zaileys' underlying WhatsApp library,
  `messages-media.js`) silently has no binary to shell out to for anything that needs it (verified:
  video-thumbnail extraction on send). A fresh `pnpm install` — in this Docker image, on a fresh VM,
  or on a new contributor's machine — would have hit this identically outside Docker; it just
  happened to not be exercised yet. `baileys`, `esbuild`, and `protobufjs`'s own ignored install
  scripts were deliberately **left** unapproved: `esbuild`/`protobufjs`'s postinstall scripts are
  legacy fallback paths pnpm's normal `optionalDependencies` resolution already makes unnecessary,
  and widening the allow-list beyond what's actually needed just grows the set of third-party
  scripts that get to run arbitrary code during install, for a WhatsApp-automation dependency chain,
  for no verified benefit.
- **`docker-compose.yml`'s `healthcheck` reflects the container's own resource view.** If Docker
  Desktop caps the VM it runs Linux containers inside (a real, common macOS/Windows setup), a
  `pnpm health-check` warning about memory/disk pressure may describe Docker Desktop's allocation,
  not your actual host machine's headroom — check Docker Desktop's own resource settings before
  reading a warning here as "the app has a leak."

## What actually changes when you move to the VM

**Nothing about this Docker setup carries over — and that's the intended design, not a gap.** You
already confirmed the VM keeps using the existing systemd path (`agents/workflows/vm-deployment.md`,
`scripts/provision-vm.sh`, `deploy/anya.service`), unchanged. Concretely:

- The VM never runs `docker build`/`docker compose up` — it clones the repo, runs `pnpm install`
  and `pnpm build` directly on the host, and systemd's `ExecStart` calls
  `node --env-file=.env dist/index.js` exactly like this image's own `CMD` does. Same command,
  different process manager.
- `.wa-session/`, `.anya-workspaces/`, `.anya-claude-config/` are **not** shared between your local
  Docker container and the VM — they're separate directories on separate machines. A session paired
  locally does not "come with you" to the VM; the VM does its own first pairing per
  `whatsapp-pairing.md`, using the same dedicated SIM. See "The double-response risk" above for the
  one real hazard that spans both environments at once (a brief overlap where both are paired
  simultaneously) — everything else about the two environments is fully independent.
- Add the `pnpm.onlyBuiltDependencies` fix above to your mental model of the VM path too: it's in
  `package.json`, so `scripts/provision-vm.sh`'s `pnpm install --frozen-lockfile` step picks it up
  automatically. No separate VM-side fix was needed — this is exactly why the fix belongs in
  `package.json` rather than in `Dockerfile`.
