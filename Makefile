# Convenience wrapper around scripts/start.sh (environment-aware: Docker
# Compose locally, systemd on a provisioned VM — see that script's own header
# for why those two stay genuinely different, not just cosmetically) plus the
# one-off ops commands already documented in agents/workflows/local-docker.md
# and agents/workflows/vm-deployment.md. Nothing here invents a new mechanism
# — every target below is a thin alias for a command already written out in
# one of those two docs.
#
# `make start` is the one command this whole file exists for: same on your
# laptop and the VM, boots Anya, and tails logs so a QR code or pairing code
# shows up the moment it's ready.

.PHONY: start stop restart status logs build migrate seed health test typecheck lint check shell clean

start: ## Start Anya (Docker locally, systemd on a provisioned VM) and tail logs.
	@./scripts/start.sh start

stop: ## Stop Anya.
	@./scripts/start.sh stop

restart: ## Restart Anya (picks up an .env change — neither Docker nor systemd hot-reload it).
	@./scripts/start.sh restart

status: ## Show whether Anya is currently running.
	@./scripts/start.sh status

logs: ## Tail Anya's logs without restarting anything.
	@./scripts/start.sh logs

build: ## Build the local Docker image (docker-compose.yml / Dockerfile).
	docker compose build

migrate: ## Run pending Drizzle migrations inside the running container.
	docker compose exec anya pnpm db:migrate

seed: ## Seed an organization profile. Usage: make seed PROFILE=src/identity/organizations/your-profile.ts
	docker compose exec anya pnpm seed:org $(PROFILE)

health: ## Run scripts/health-check.ts inside the running container.
	docker compose exec anya pnpm health-check

shell: ## Open a shell inside the running container, for anything not covered above.
	docker compose exec anya sh

test: ## Run the unit test suite on the host (no Docker needed).
	pnpm test

typecheck: ## Type-check the project on the host.
	pnpm typecheck

lint: ## Lint the project on the host.
	pnpm lint

check: typecheck lint test ## Run typecheck + lint + test together (the same three used before every PR in this repo).

clean: ## Stop and remove the local container (does NOT touch .wa-session/, .anya-workspaces/, or .anya-claude-config/ — those are host bind mounts, not volumes).
	docker compose down
