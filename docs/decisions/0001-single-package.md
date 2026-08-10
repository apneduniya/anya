# 0001. Ship Anya as a single package, not a pnpm workspace

- **Status:** accepted
- **Date:** 2026-08-10

## Context

The sibling `rocky` repo is a pnpm workspace monorepo (`@rocky-proxy/core`, `/claude`,
`/claude-cli`, `/codex`, `/sdk`), and matching its conventions is a stated goal so the team moves
between repos without friction.

But Anya is architecturally different: it is **one long-running process** holding a WhatsApp
socket (`architecture.md` §1). There is no second deployable, no library published for external
consumption, and no independent release cadence between parts. The module boundaries that matter
— `transport/`, `social/publish/`, `social/listen/` — are enforced by a one-way dependency rule
and explicit public surfaces, not by package manifests.

Rocky's workspace exists because it genuinely ships several artifacts (an Electron app plus four
publishable adapter packages). Copying the structure without the reason imports the cost —
cross-package builds, version pinning, `workspace:*` bookkeeping — for none of the benefit.

## Decision

One package at the repo root. Modules live under `src/` with the boundaries defined in
`architecture.md` §3, enforced by convention and lint rules rather than package separation.

Adopt Rocky's *toolchain* conventions unchanged: TypeScript, ESM, Node >= 24, pnpm, `tsup`,
`vitest`, `oxlint` + `oxfmt`.

## Consequences

**Easier:** one build, one test run, one dependency graph. Refactoring a module boundary is a
file move, not a package migration. Faster to start.

**Harder:** nothing prevents a cross-module import that violates the dependency direction, so
that rule needs a lint constraint rather than being structurally impossible. Add an
`oxlint` restricted-import rule when the module tree exists.

**Committed to:** if a second deployable ever appears — a web dashboard, or extracting the
listening adapters for reuse — this becomes a workspace at that point. Splitting later is a
mechanical change; the module boundaries were designed to survive it.

## Alternatives considered

**pnpm workspace from day one.** Rejected: it solves independent versioning and multi-artifact
publishing, neither of which Anya has. The consistency-with-rocky argument is real but is
satisfied by matching the toolchain, which is what a developer actually experiences day to day.
