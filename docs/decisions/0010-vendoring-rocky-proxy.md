# 0010. Vendor @rocky-proxy/{core,claude,claude-cli,codex,sdk} in full; pin off Codex

- **Status:** accepted
- **Date:** 2026-08-11

## Context

`agent/` (phase 4) needs `@rocky-proxy/sdk` — the provider-agnostic session contract Anya is
built on (`AGENTS.md`: "The AI engine is **rocky-proxy** ... which wraps the Claude Agent SDK
behind a provider-agnostic session contract"). Before planning that phase, its real API was
verified directly against the source in the sibling `rocky` repo
(`/Users/thatsmeadarsh/myprograms/rocky`, `buglerock-capital/irock-desktop`), not assumed from
`AGENTS.md`'s summary. Two facts from that research drive this decision:

1. **`@rocky-proxy/sdk` is not published to any registry.** `npm view @rocky-proxy/sdk` returns
   404. It exists only as a `workspace:*` package inside rocky's own pnpm workspace
   (`pnpm-workspace.yaml`: `packages/*`, `apps/*`). Anya has no dependency path to it as a
   separate, single-package repo (ADR 0001) — `agent/` cannot compile until this is resolved.
2. **Codex's session protocol silently drops the fields Anya's whole permission model depends
   on.** `SessionOptions.allowedTools`/`disallowedTools`/`mcpServers` map to nothing on the Codex
   provider — its own source comments them as "intentionally not mapped (no protocol field)," and
   `ProviderCapabilities.mcpRuntime` is `false` for Codex, `true` for `claude`/`claude-cli`. Anya's
   entire authorization model (`permissions-and-intents.md`: "a tool that is absent from the
   session cannot be called") depends on that mapping actually removing tools from the session —
   on Codex, every tool would remain present regardless of the resolved capability set.

## Decision

**Vendor the full package — source, config, and pre-built output, not just `dist/` — into
`vendor/rocky-proxy/` inside Anya's own repo,** via `scripts/vendor-rocky-proxy.sh`
(`pnpm vendor:rocky-proxy`). Each package directory contains real TypeScript `src/`, a flattened
`tsconfig.json` (rocky's own tsconfigs extend a shared monorepo-wide base config; that inheritance
is resolved and inlined so nothing in the vendored copy references a path outside it),
`tsup.config.ts`, pre-built `dist/`, and `package.json` with internal `workspace:*` dependencies
rewritten to `file:../<pkg>` references pointing at sibling vendored packages, never at the rocky
repo. Anya's own `package.json` depends on `"@rocky-proxy/sdk": "file:./vendor/rocky-proxy/sdk"`.

**Verified, not assumed:** with the sibling `rocky` repo renamed out of the way entirely, a clean
`pnpm install` + `pnpm typecheck` + `pnpm lint` + `pnpm test` + `pnpm build` all pass, and a
constructed `RockyProxy` session resolves and lists providers correctly. The rocky repo is needed
only to *re-vendor a future update*, never to install, build, or run Anya.

`vendor/rocky-proxy/*/src` is excluded from Anya's own `tsc` (`tsconfig.json`'s `include`) and
`oxlint` (`ignorePatterns`) scope — it is vendored third-party code, not held to Anya's own style,
and `dist/` (already excluded, unaffected by ADR 0009's later `/dist/` anchoring fix) is what
Anya's build actually consumes.

**Codex is vendored (its `dist`/`src` exist under `vendor/rocky-proxy/codex/`) but never
registered.** `@rocky-proxy/sdk`'s own module has a static import of `@rocky-proxy/codex`, so it
must exist on disk for the module to load at all — but `agent/`'s composition-root code
constructs `RockyProxy` with an explicit provider array,
`new RockyProxy([new ClaudeCliProvider(), new ClaudeProvider()])`, never including
`CodexProvider`. Codex is not a supported provider for Anya's capability-gated sessions, full
stop — this is a security constraint, not a "not implemented yet."

## Consequences

**Easier:** zero ongoing dependency on the rocky repo's existence, layout, or availability. A
disposable-VM deploy (ADR 0004) needs only Anya's own repo checked out — no second repo to clone,
no path coordination between them. `git blame`/`git log` on the vendored code shows exactly what
changed and when, same as any other committed file.

**Harder:** rocky-proxy's own bug fixes and new features require an explicit re-vendor
(`pnpm vendor:rocky-proxy`) rather than arriving automatically via `pnpm update`. The vendored
copy will drift from rocky's `main` over time unless someone deliberately re-runs the script — no
different in kind from any other pinned dependency, but worth naming since there's no `npm outdated`
signal for it. Also surfaced while verifying this: `oxfmt`'s `ignorePatterns` config key is a
no-op (verified empirically — it walks whatever isn't `.gitignore`-excluded, regardless of that
key), so `pnpm format`/`format:check` had to be scoped to explicit paths in `package.json` rather
than relying on config to keep them off `vendor/`. `oxlint`'s `ignorePatterns` is real and was
verified to work correctly for the same directory.

**Committed to:** `claude`/`claude-cli` are the only supported rocky-proxy providers for any
future Anya session. If Codex ever needs supporting, that requires rocky-proxy itself to gain a
per-session tool-scoping mechanism for it first — not an Anya-side workaround, since there is no
safe way to approximate capability-gating with a provider that has no protocol field for it.

**Addendum (2026-08-11):** which of `claude`/`claude-cli` actually gets *used* was originally a
hardcoded `DEFAULT_PROVIDER = "claude-cli"` constant — meaning a device with no `claude` CLI
installed at all, but a perfectly valid `ANTHROPIC_API_KEY`, would still try to spawn a
nonexistent binary and fail, never falling back to the `claude` provider registered right next to
it "for parity." Fixed in `rocky/index.ts`'s `resolveDefaultProvider`, resolved once at boot (a
real `ClaudeCliProvider.auth.status()` check, not a guess): `claude-cli` if this device has a
usable session, else `claude` if `ANTHROPIC_API_KEY` is configured, else a loud boot-time
`NoUsableClaudeProviderError` rather than a confusing failure on the first real message.

## Alternatives considered

**Publish `@rocky-proxy/*` to npm or a private registry.** Rejected for now: rocky-proxy is
`v0.1.0` and, by its own source comments, not even routed to production inside its own repo yet
(rocky-desktop runs `claude-cli`, not the SDK `claude` adapter, at time of writing). Publishing
now means committing to a version boundary on an API that is still actively moving. Revisit if
rocky-proxy stabilizes and a second consumer besides Anya appears.

**A `file:` dependency pointing directly at the sibling `../rocky` checkout.** Rejected: this
was the first design tried (see git history) and works for local development, but fails ADR
0001's own single-package intent in practice — a deploy target needs both repos present and
path-aligned, and `pnpm install` becomes non-reproducible off this one machine's exact layout.
Superseded by full vendoring, verified standalone as above.

**Merge Anya into the rocky pnpm workspace.** Rejected: directly contradicts ADR 0001 ("single
package, not a pnpm workspace" — a deliberate choice for Anya specifically, reasoned through
there) and entangles a volunteer-run chapter bot's release cycle with a separate, broader
product's monorepo. Would need an ADR 0001 supersession to justify, not a quiet restructure — no
reason to do that surfaced here.

**Support Codex behind a degraded/best-effort permission model.** Rejected outright, not just
deferred: "best-effort" authorization is not authorization (`permissions-and-intents.md`:
"Anyone who treats the classifier as the gate has built an authorisation system out of a
suggestion" — the same reasoning applies to a provider that can't actually remove a tool from a
session). Pin off Codex entirely instead.
