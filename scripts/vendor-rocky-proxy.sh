#!/usr/bin/env bash
# Re-vendors @rocky-proxy/{core,claude,claude-cli,codex,sdk} from the sibling
# rocky monorepo into vendor/rocky-proxy/ — the ENTIRE package, not just the
# built output: source, tsconfig (flattened, self-contained — no reference
# back to rocky's monorepo-wide base config), tsup config, pre-built dist,
# package.json, and the licence. Once this has run and been committed, Anya
# has zero dependency on the rocky repo existing on disk at all — see
# vendor/rocky-proxy/README.md for why this exists (rocky-proxy is
# unpublished and workspace-only) and what it deliberately does not change
# (Anya stays a single package, ADR 0001; Codex is vendored for structural
# completeness — sdk statically imports it — but Anya's own composition root
# never routes to it, ADR 0010).
#
# Usage: pnpm vendor:rocky-proxy [path-to-rocky-repo]
#   Defaults to ../rocky relative to this repo, matching the layout this was
#   developed against. Refuses to run against a dirty working tree or a
#   branch other than main — vendoring is meant to pull a known, reviewable
#   commit, not whatever happens to be checked out. The rocky repo is only
#   ever needed to RE-vendor (pull an update); it is not needed for Anya to
#   install, build, typecheck, or run.

set -euo pipefail

ROCKY_DIR="${1:-../rocky}"
ANYA_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR_DIR="$ANYA_ROOT/vendor/rocky-proxy"
PROXY_SRC="$ROCKY_DIR/packages/rocky-proxy"
BASE_TSCONFIG="$ROCKY_DIR/packages/core/tsconfig.json"

if [ ! -d "$PROXY_SRC" ]; then
  echo "fatal: no packages/rocky-proxy under '$ROCKY_DIR' — pass the rocky repo path as an argument" >&2
  exit 1
fi
if [ ! -f "$BASE_TSCONFIG" ]; then
  echo "fatal: expected shared base tsconfig at '$BASE_TSCONFIG' (each package's tsconfig extends it) — layout has changed, update this script" >&2
  exit 1
fi

cd "$ROCKY_DIR"
BRANCH="$(git branch --show-current)"
if [ "$BRANCH" != "main" ]; then
  echo "fatal: rocky repo is on branch '$BRANCH', not main — check out main before vendoring" >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "fatal: rocky repo has uncommitted changes — vendoring pulls a known commit, not a dirty tree" >&2
  exit 1
fi
COMMIT="$(git rev-parse HEAD)"
COMMIT_DATE="$(git log -1 --format=%cd --date=short)"

echo "Vendoring @rocky-proxy/{core,claude,claude-cli,codex,sdk} from $ROCKY_DIR @ $COMMIT ($COMMIT_DATE)"

echo "Building..."
pnpm --filter @rocky-proxy/core --filter @rocky-proxy/claude \
     --filter @rocky-proxy/claude-cli --filter @rocky-proxy/codex \
     --filter @rocky-proxy/sdk build

echo "Copying source, config, dist, package.json..."
rm -rf "$VENDOR_DIR"
mkdir -p "$VENDOR_DIR"
for pkg in core claude claude-cli codex sdk; do
  mkdir -p "$VENDOR_DIR/$pkg"
  cp -R "$PROXY_SRC/$pkg/src" "$VENDOR_DIR/$pkg/src"
  cp -R "$PROXY_SRC/$pkg/dist" "$VENDOR_DIR/$pkg/dist"
  cp "$PROXY_SRC/$pkg/package.json" "$VENDOR_DIR/$pkg/package.json"
  cp "$PROXY_SRC/$pkg/tsup.config.ts" "$VENDOR_DIR/$pkg/tsup.config.ts"
done
cp "$ROCKY_DIR/LICENSE.md" "$VENDOR_DIR/LICENSE.md"

echo "Flattening tsconfig.json per package (inlining the shared base — no external extends)..."
python3 - "$PROXY_SRC" "$BASE_TSCONFIG" "$VENDOR_DIR" <<'PYEOF'
import json, pathlib, sys

proxy_src, base_tsconfig_path, vendor_dir = (pathlib.Path(a) for a in sys.argv[1:4])
base = json.loads(base_tsconfig_path.read_text())

for pkg in ["core", "claude", "claude-cli", "codex", "sdk"]:
    child = json.loads((proxy_src / pkg / "tsconfig.json").read_text())
    merged_options = {**base.get("compilerOptions", {}), **child.get("compilerOptions", {})}
    flattened = {
        "compilerOptions": merged_options,
        "include": child.get("include", base.get("include")),
        "exclude": child.get("exclude", base.get("exclude")),
    }
    (vendor_dir / pkg / "tsconfig.json").write_text(json.dumps(flattened, indent=2) + "\n")
PYEOF

echo "Rewriting internal workspace:* deps to file: references..."
python3 - "$VENDOR_DIR" <<'PYEOF'
import json, pathlib, sys

vendor_dir = pathlib.Path(sys.argv[1])
name_to_dir = {
    "@rocky-proxy/core": "core",
    "@rocky-proxy/claude": "claude",
    "@rocky-proxy/claude-cli": "claude-cli",
    "@rocky-proxy/codex": "codex",
    "@rocky-proxy/sdk": "sdk",
}
for pkg in ["core", "claude", "claude-cli", "codex", "sdk"]:
    p = vendor_dir / pkg / "package.json"
    data = json.loads(p.read_text())
    deps = data.get("dependencies", {})
    for dep_name in list(deps.keys()):
        if dep_name in name_to_dir:
            deps[dep_name] = f"file:../{name_to_dir[dep_name]}"
    p.write_text(json.dumps(data, indent=2) + "\n")
PYEOF

cat > "$VENDOR_DIR/README.md" <<EOF
# Vendored: @rocky-proxy/{core,claude,claude-cli,codex,sdk}

Vendored **in full — source, config, and pre-built output** — from
\`buglerock-capital/irock-desktop\` (the \`rocky\` sibling repo) at commit
\`$COMMIT\` ($COMMIT_DATE), branch \`main\`.

**Why vendored, not a live dependency**: \`@rocky-proxy/sdk\` is not published to any registry —
it only exists as a \`workspace:*\` package inside rocky's own pnpm workspace. Anya is a
deliberately single-package repo (ADR 0001) with no workspace membership in common with rocky.
See \`docs/decisions/0010-vendoring-rocky-proxy.md\`.

**This is a complete, standalone copy, not just the build output.** Each package directory
contains \`src/\` (the real TypeScript source), a flattened \`tsconfig.json\` (rocky's own package
tsconfigs extend a shared monorepo-wide base config — that inheritance is resolved and inlined
here, so nothing in this directory references any path outside it), \`tsup.config.ts\`, the
pre-built \`dist/\`, and \`package.json\`. **Once committed, Anya has no dependency on the rocky repo
existing on disk at all** — \`pnpm install\`/\`build\`/\`typecheck\`/\`test\` all resolve entirely from
this directory. The rocky repo is only ever needed again to pull a *future update*
(\`pnpm vendor:rocky-proxy\`), never to use what's already here.

Anya depends on \`@rocky-proxy/sdk\` via a plain \`file:\` reference (\`package.json\`'s
\`dependencies\`), and each vendored package's own \`package.json\` points at its sibling vendored
packages the same way, so \`pnpm install\` resolves the whole graph from this directory alone.

**Codex is vendored but never used.** \`@rocky-proxy/sdk\`'s own module statically imports
\`@rocky-proxy/codex\`, so it must exist for the module to load — but Anya's composition root never
constructs a \`CodexProvider\` (ADR 0010: Codex's session protocol has no per-session
\`allowedTools\`/\`disallowedTools\`/\`mcpServers\` field, so Anya's capability-gating would silently
do nothing on it).

**Licence**: Apache-2.0, © General Action, Inc. — see \`LICENSE.md\` in this directory. The vendored
source (\`src/\`) is excluded from Anya's own \`tsc\`/\`oxlint\` scope (see \`tsconfig.json\`'s
\`include\` and \`.oxlintrc.json\`'s \`ignorePatterns\`) — it is not our code to hold to our own style,
and it is already compiled into \`dist/\`, which is what Anya's own build actually consumes.
\`pnpm format\`/\`format:check\` are scoped to explicit paths in \`package.json\` for the same reason:
\`oxfmt\`'s own \`ignorePatterns\` config key was verified to be a no-op (it silently walks
\`.gitignore\`-eligible files regardless), so an unscoped \`oxfmt .\` would reformat this directory's
vendored source and break its byte-for-byte match with upstream — do not remove the explicit path
list from those scripts.

## Updating

\`\`\`
pnpm vendor:rocky-proxy [path-to-rocky-repo]   # defaults to ../rocky
\`\`\`

Refuses to run unless the rocky repo is on \`main\` with a clean working tree — vendoring pulls a
known, reviewable commit, never an arbitrary local state. Re-run \`pnpm install\` afterward, then
\`pnpm typecheck && pnpm test\` before committing the result. Update the commit hash/date above (the
script rewrites this file, so this instruction is really "review the diff," not "edit it by hand").
EOF

echo "Done. Vendored commit $COMMIT — run 'pnpm install' next."
