# 0020. A chat/memory viewer as a second deployable, without converting to a pnpm workspace

- **Status:** accepted
- **Date:** 2026-08-21

## Context

The operator asked, directly: *"Create a web app where it will be showing whatever Anya has
chatted with, with a proper UI... loading chat messages and all via the database itself, via the
archive itself, so that I can also see what Anya is seeing from Anya's perspective, including
memories and all... I should also be able to see images, videos, etc., every single thing like a
normal WhatsApp."*

ADR 0001 named exactly this case: *"Committed to: if a second deployable ever appears — **a web
dashboard**, or extracting the listening adapters for reuse — this becomes a workspace at that
point."* A web dashboard is precisely what was asked for, so this decision is that ADR's own
named trigger firing, not a fresh architectural question — the only real question left is *how*
to add it.

The day before this request, a real incident (`scripts/sync-mock-db.ts`'s own header) established
that mock and real data being visually indistinguishable is a genuine, already-realized failure
mode, not a hypothetical — a fact that directly shapes this tool's own required feature (a source
selector, loudly labelled) rather than being optional polish.

## Decision

**`viewer/` is a fully separate, standalone project — its own `package.json`, its own
`pnpm install`, its own `node_modules` — not a pnpm workspace member of the root project, and not
referenced from the root `package.json` at all.**

This is deliberately *not* the same as converting to a real pnpm workspace, which ADR 0001
describes as the eventual answer once a second deployable exists. A full workspace conversion
(`pnpm-workspace.yaml`, moving the existing single-package tree into a subpackage, updating every
tool config — `tsup`, `vitest`, `oxlint`, CI, `Dockerfile`, `drizzle.config.ts` — that currently
assumes a root-level single package) is a large, high-risk mechanical change across a codebase with
75+ commits of accumulated convention built on the single-package assumption, for a tool that
shares nothing with the main app at *runtime* — it only reads the same database. A plain sibling
directory with its own manifest gets total dependency isolation (a stray `react`/`vite` dependency
can never affect the main app's install, build, or bundle size) without any of that migration risk,
and is not a novel pattern here: `vendor/rocky-proxy/` already demonstrates a subdirectory with its
own independent `package.json`s living inside this single-package repo (linked via `file:`
references specifically because Anya genuinely depends on that code at runtime — which the viewer
does not).

**It reuses `src/db/schema.ts` and `src/attachments/r2.ts` directly, via plain relative imports.**
Not a package dependency (no workspace link exists to make one), and deliberately not a
hand-duplicated copy of either — a copy of ~700 lines of table definitions would drift from the
real schema the first time either changed independently, exactly the kind of two-copies-of-the-
same-truth problem this codebase avoids everywhere else (`scope/`'s own consolidation, ADR 0015).
A relative import has no such risk: it is compiled against the literal current schema file, always.

**Read-only, and only ever bound to `127.0.0.1`.** No write endpoint exists in the API at all — not
"gated," entirely absent, since this tool's whole job is looking, never acting. Serving real
private chat content and PII with zero authentication is only acceptable for something that never
listens on anything but loopback; every doc this decision touches (`viewer/README.md`,
`viewer/server/index.ts`'s own header) states this as a hard rule, not a default.

**A required, always-visible source banner distinguishes real from mock data.** Not a nice-to-have:
this is the same failure mode `scripts/sync-mock-db.ts` exists to prevent, applied to a *viewing*
tool instead of a *writing* one — a person who can't immediately tell whether what they're looking
at is real or test data is exposed to the identical class of confusion, just one step removed from
causing it themselves.

## Consequences

**Easier:** the operator can now see literally everything Anya's own database holds — every
chat, every attachment, every memory record, from either database — without a psql session or
reading raw JSON. `agent/context.ts`'s own "what does Anya actually see" question now has a direct,
visual answer instead of requiring code-reading to reconstruct.

**Harder, and accepted knowingly:**

- **Two `pnpm install`s, two `node_modules` trees, in one repo.** A contributor has to know to
  `cd viewer && pnpm install` separately — not automatic, and easy to forget. Documented plainly in
  `viewer/README.md`'s setup section rather than papered over.
- **Schema drift is possible in one direction only.** A change to `src/db/schema.ts` is
  automatically reflected in the viewer next time it's run (good) — but if `drizzle-orm`'s major
  version ever diverges between the two `package.json`s, the relative import could fail to
  typecheck against a schema file written for a different version. Pinned to the same `drizzle-orm`
  version as the root `package.json` today; keeping that pin in sync on a future upgrade is a manual
  discipline, not an enforced one.
- **No test suite for the viewer.** It is a genuinely small, mostly-declarative UI over existing,
  already-tested data — the actual risk surface (does `src/db/schema.ts` return the right rows) is
  covered by the main app's own extensive test suite. Revisit if the viewer grows real logic beyond
  formatting and pagination.
- **The Pipedream-connection contamination risk `agents/workflows/local-docker.md` already
  discloses for `mock:whatsapp` is unrelated to and unaffected by this tool** — the viewer never
  calls any third-party API, only reads Postgres and (optionally) R2.

## Alternatives considered

**Converting to a real pnpm workspace now, since ADR 0001 named this as the eventual answer** —
rejected for this specific tool: ADR 0001's own reasoning was "splitting later is a mechanical
change," which is true, but there is a real difference between "mechanical" and "free" — the
migration touches CI, Docker, every tool config, and the vendored `rocky-proxy` packages' own
`file:` references, for a tool that needs none of the benefits a workspace provides (shared
versioning, cross-package builds). Revisit if a *third* deployable appears, or if the viewer and
the main app ever need to genuinely share more than a schema file.

**A read-only SQL/psql-based workflow (documented queries, no UI)** — rejected: the actual ask was
explicit about wanting a real UI ("like a normal WhatsApp"), and rendering attachments (images,
video, audio) and a WhatsApp-style thread has no reasonable un-UI'd equivalent.

**Building the viewer inside `src/` as new routes on the main app's own process** — rejected: it
would mean the WhatsApp-facing production process also serves an unauthenticated web UI over its
own database, turning a local debugging convenience into a live attack surface on the one process
that must stay in a live WhatsApp session (ADR 0007). A fully separate process that never runs
unless someone deliberately starts it has no such exposure.
