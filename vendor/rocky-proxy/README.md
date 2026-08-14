# Vendored: @rocky-proxy/{core,claude,claude-cli,codex,sdk}

Vendored **in full — source, config, and pre-built output** — from
`buglerock-capital/irock-desktop` (the `rocky` sibling repo) at commit
`32c4d692bf955c2dc2281b310de57c120d8e996f` (2026-07-22), branch `main`.

**Why vendored, not a live dependency**: `@rocky-proxy/sdk` is not published to any registry —
it only exists as a `workspace:*` package inside rocky's own pnpm workspace. Anya is a
deliberately single-package repo (ADR 0001) with no workspace membership in common with rocky.
See `docs/decisions/0010-vendoring-rocky-proxy.md`.

**This is a complete, standalone copy, not just the build output.** Each package directory
contains `src/` (the real TypeScript source), a flattened `tsconfig.json` (rocky's own package
tsconfigs extend a shared monorepo-wide base config — that inheritance is resolved and inlined
here, so nothing in this directory references any path outside it), `tsup.config.ts`, the
pre-built `dist/`, and `package.json`. **Once committed, Anya has no dependency on the rocky repo
existing on disk at all** — `pnpm install`/`build`/`typecheck`/`test` all resolve entirely from
this directory. The rocky repo is only ever needed again to pull a *future update*
(`pnpm vendor:rocky-proxy`), never to use what's already here.

Anya depends on `@rocky-proxy/sdk` via a plain `file:` reference (`package.json`'s
`dependencies`), and each vendored package's own `package.json` points at its sibling vendored
packages the same way, so `pnpm install` resolves the whole graph from this directory alone.

**Codex is vendored but never used.** `@rocky-proxy/sdk`'s own module statically imports
`@rocky-proxy/codex`, so it must exist for the module to load — but Anya's composition root never
constructs a `CodexProvider` (ADR 0010: Codex's session protocol has no per-session
`allowedTools`/`disallowedTools`/`mcpServers` field, so Anya's capability-gating would silently
do nothing on it).

**Licence**: Apache-2.0, © General Action, Inc. — see `LICENSE.md` in this directory. The vendored
source (`src/`) is excluded from Anya's own `tsc`/`oxlint` scope (see `tsconfig.json`'s
`include` and `.oxlintrc.json`'s `ignorePatterns`) — it is not our code to hold to our own style,
and it is already compiled into `dist/`, which is what Anya's own build actually consumes.
`pnpm format`/`format:check` are scoped to explicit paths in `package.json` for the same reason:
`oxfmt`'s own `ignorePatterns` config key was verified to be a no-op (it silently walks
`.gitignore`-eligible files regardless), so an unscoped `oxfmt .` would reformat this directory's
vendored source and break its byte-for-byte match with upstream — do not remove the explicit path
list from those scripts.

## Updating

```
pnpm vendor:rocky-proxy [path-to-rocky-repo]   # defaults to ../rocky
```

Refuses to run unless the rocky repo is on `main` with a clean working tree — vendoring pulls a
known, reviewable commit, never an arbitrary local state. Re-run `pnpm install` afterward, then
`pnpm typecheck && pnpm test` before committing the result. Update the commit hash/date above (the
script rewrites this file, so this instruction is really "review the diff," not "edit it by hand").

**Re-vendoring overwrites everything, including any hand-patch below — re-apply patches
afterward.** The script does a clean pull from upstream; it has no concept of a local deviation to
preserve. Check this list against the diff before committing a re-vendor.

## Patches applied on top of upstream (re-apply after every re-vendor)

- **`claude-cli/src/options.ts` — `providerOptions.settings` → `--settings` (2026-08-14, plan 0005
  Phase 4).** `buildClaudeArgs` translates `SessionOptions.providerOptions.settings` (a string —
  passed through verbatim, for a settings file path — or an object, `JSON.stringify`'d) into the
  real, verified `--settings <file-or-json>` CLI flag. The direct-API `claude` provider
  (`claude/src/options.ts`) already spreads `providerOptions` straight onto its SDK options object;
  `claude-cli` has no equivalent options object, only an argv, so this is an explicit per-key
  mapping rather than a blind spread. This is the flag Claude Code's own real settings-file-
  configured sandbox (bubblewrap/Seatbelt/Docker/gVisor tiers, `sandbox.credentials: mask`) is
  configured through — added because `tools/exec/`'s shell primitive needs it; upstream `rocky`
  had no reason to wire it since it has no equivalent primitive.

- **`claude-cli/src/provider.ts` — `createSession` no longer injects `ANTHROPIC_API_KEY`
  (2026-08-15, real incident).** Upstream unconditionally injected
  `this.auth.getApiKey()` (`process.env.ANTHROPIC_API_KEY`, captured once at provider
  *construction*) into every session's `env` whenever an API key was present anywhere in the
  host process's environment — silently switching this provider's billing from the subscription
  to metered API usage regardless of what a caller's own `SessionOptions.env` said, and
  regardless of the fact that this provider's entire reason to exist (vs. the separate
  `ClaudeProvider`/`"claude"`) is using the subscription instead. Real incident: Anya's
  `claude-cli` sessions kept failing with "credit balance too low" — an API-billing message —
  on a provider explicitly chosen because it uses the subscription, because `ANTHROPIC_API_KEY`
  happened to also be configured (for an unrelated, since-removed mid-turn fallback feature) and
  that account's API credit balance was empty. Verified live, twice: the injection reproduced
  reliably with a real (empty-balance) key present even after a per-call `env` override attempt
  (which does nothing — the injection happens *after* any such override, inside this method), and
  a real conversational turn succeeded on the subscription alone once this patch was applied, key
  still present in `.env`. **Applied to both `src/provider.ts` and the pre-built
  `dist/index.js`** (no sibling `rocky` repo was available to re-run the real build) — re-apply
  to both on every re-vendor, and prefer running a real build over hand-patching `dist/` again if
  the sibling repo is available next time.
