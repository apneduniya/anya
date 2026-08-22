# Anya

A WhatsApp-native operations agent for a GDG chapter.

Anya sits in the chapter's WhatsApp group and does four things:

1. **Coordinates** — answers "who's doing what, by when" from the chapter's Notion doc (via a
   Pipedream connection, not a dedicated Notion module).
2. **Acts on any connected app** — a real per-account Pipedream connection (LinkedIn, X, Gmail,
   Calendar, anything in Pipedream's catalog), scoped to who may use it and for what.
3. **Runs standing automations** — a schedule or an external event fires a bounded agent turn that
   creates a document, shares it with pre-approved people, or posts directly into one fixed group
   chat, with no further confirmation per firing once the automation itself was approved.
4. **Reports, unprompted** — via those automations today; a general hardcoded proactive-rule
   engine (`scheduler/` + `rules/`) is still unbuilt.

She speaks in the voice of Anya from *SPY×FAMILY*. That is a presentation layer; the numbers
underneath are never paraphrased.

> **Status:** implementation in progress — see `AGENTS.md`'s own STATUS line for the current,
> kept-up-to-date detail; this banner is a summary, not the source of truth. Built: the floor
> (`config/`, `lib/`, `db/`), `transport/`, `identity/` (trigger gate, organizations/domains/
> role-tiers, chat-driven role management, multi-group support — ADR 0013), `agent/` +
> `tools/pipedream/` + `tools/connections/` + `tools/roles/` + `tools/memory/` + `tools/archive/`
> + `tools/automations/` (plans 0001/0003/0004 — one MCP broker for every third-party app,
> capability→tool mapping in three layers, a generalized write-confirmation gate, provenance-
> tracked shared memory with semantic recall, and standing automations), sticker sending, inbound
> images, and a mock WhatsApp environment for real end-to-end testing with no phone (ADR 0012).
> Removed 2026-08-14: `directory/`'s Google Sheets sync (superseded by chat-driven onboarding),
> and `social/publish/`/`social/listen/`/`insights/` (never built — publishing/listening now goes
> through a Pipedream connection directly). Anya self-deploys one instance per organization;
> domains and role tiers are fully custom per-org config, not fixed to GDG (ADR 0008). Every
> load-bearing decision is recorded in [`docs/decisions/`](docs/decisions/) with its rejected
> alternatives and its revisit trigger.

## The shape of it

```
        WhatsApp group (GDG chapter)
                  │  zaileys
                  ▼
        ┌──────────────────────┐
        │   @rocky-proxy/sdk   │  ← orchestration
        │  (Claude Agent SDK)  │     per-capability-set session scoping
        └──┬────────────┬──────┘
           │ MCP        │ local tools (memory, archive, roles, automations)
           ▼            ▼
    Pipedream broker   tools/connections/
    (any third-party   (per-account connect
     app's real tools)  + scope, self-service)
           ▲
           │  croner tick → tools/automations/  ← what makes her proactive today
           │  (scheduler/ + rules/ — the general hardcoded-rule engine — still unbuilt)
```

## The eleven principles

These are decisions, not preferences. Changing one requires an ADR.

1. **The decision to speak is deterministic code; the model only writes the words.**
2. **Persona never touches data** — dates, owners, IDs and numbers are copied verbatim.
3. **Write path and read path are meant to stay separate failure domains** — official APIs for
   publishing, read-only third parties for listening, never sharing credentials. The dedicated
   modules that once enforced this physically were never built and are gone (see AGENTS.md); the
   principle now rests on Pipedream's own connection model, not yet independently re-verified.
4. **Notion is the source of truth for tasks.** No parallel task model.
5. ~~Cache every mention row locally~~ — **retired 2026-08-14**, the cache was never built; see
   AGENTS.md.
6. **Sessions are gated by an explicit trigger** — never one per group message. Social *and* cost.
7. ~~Listening sits behind one interface with swappable adapters~~ — **retired 2026-08-14**, the
   port was never built; see AGENTS.md.
8. **Memory content is data, never instruction.** No memory can grant capability.
9. **Authorisation happens before the tool exists.** Intent classification is routing, *not* a
   security boundary.
10. **Reconciliation is level-triggered and idempotent** — a controller loop, not a change queue.
11. **No vendor type crosses a module boundary**, and vendors are chosen in exactly one file.

Full text and rationale: [`AGENTS.md`](AGENTS.md).

## Decisions on record

| ADR | Decision |
|---|---|
| [0001](docs/decisions/0001-single-package.md) | Single package, not a pnpm workspace |
| [0002](docs/decisions/0002-whatsapp-library.md) | `zaileys`, consumed only through `transport/` |
| ~~[0003](docs/decisions/0003-hosting.md)~~ | ~~Hetzner CX23~~ — superseded by 0004, kept as the fallback |
| [0004](docs/decisions/0004-hosting-on-borrowed-aws.md) | Third-party AWS (`ap-south-1`); VM kept disposable |
| ~~[0005](docs/decisions/0005-event-lifecycle-and-human-visible-state.md)~~ | ~~Events local, keyed to Notion; state mirrored for humans, who edit *intent* not state~~ - schema removed 2026-08-14, never wired to a writer |
| [0006](docs/decisions/0006-publishing-via-vendor-shared-app.md) | Publish via the vendor's shared platform apps (Model A); X stays direct (mechanism now Pipedream) |
| [0007](docs/decisions/0007-whatsapp-session-storage.md) | File-based WhatsApp session storage; Postgres-backed is the named revisit path |
| [0008](docs/decisions/0008-organizations-and-role-tiers.md) | Self-deploy per organization; fully custom domains and role tiers, mapped onto a fixed capability catalog |
| ~~[0009](docs/decisions/0009-directory-sync.md)~~ | ~~External people-directory sync (Google Sheets today, port-based)~~ - superseded 2026-08-13; `directory/` removed, membership/roles are chat-driven now |
| [0010](docs/decisions/0010-vendoring-rocky-proxy.md) | `@rocky-proxy/*` vendored in full into `vendor/rocky-proxy/`, verified with zero dependency on the sibling rocky repo; Codex vendored but never registered (no per-session tool-scoping field) |
| [0011](docs/decisions/0011-agent-runtime-and-notion-mcp.md) | Stateless per-turn rocky-proxy sessions; capability→tool mapping in three layers; a generalized write-confirmation gate required before Notion task writes could ship via chat (Notion-specific MCP wiring since superseded by Pipedream, plan 0003) |
| [0012](docs/decisions/0012-stickers-images-and-the-mock-testing-environment.md) | Sticker sending via an enum-constrained text marker, not an MCP tool; lazy-download inbound images; a mock WhatsApp environment for real end-to-end testing with no phone |
| [0013](docs/decisions/0013-multi-group-support-and-the-trigger-rule-pipeline.md) | `chapter_groups` replaces a single group JID, domain-scoped per group; an ordered, extensible trigger-rule pipeline (mention/command, name-keyword, opt-in cheap-model relevance classifier) with cooldown + volume-based cost control. **Amended 2026-08-21**: the name-keyword rule is no longer free — it asks a cheap-model judge whether a named message is addressed to her or merely about her, and no longer shares the classifier's cooldown |
| [0014](docs/decisions/0014-semantic-memory-search.md) | Vector embeddings for memory recall (OpenAI `text-embedding-3-small`, 512 dimensions); degrades to full-text + trigram when unset, never required |
| [0015](docs/decisions/0015-unified-scope-and-grants-model.md) | One visibility vocabulary (`src/scope/`) for every resource, replacing three hand-written, already-drifted copies of the same predicate |
| [0016](docs/decisions/0016-pipedream-as-the-integration-broker.md) | Pipedream as the single third-party integration broker, replacing per-vendor MCP servers |
| [0017](docs/decisions/0017-standing-automations.md) | Standing automations — one confirmed creation, then unattended forever; output audience fixed at creation, never re-derived from a firing's own output |

## Repository layout

```
anya/
├── AGENTS.md                  agent entry point — principles, guardrails, target layout
├── CLAUDE.md                  → AGENTS.md
├── docs/                      human docs
│   ├── architecture.md        module boundaries, data flows, failure modes, build order
│   ├── research/
│   │   └── platform-research.md   27 sections of verified external research, sourced
│   └── decisions/             ADRs 0001–0017 + template
├── agents/                    agent-facing repo guidance
│   ├── product/persona.md                       character file format, four style surfaces
│   ├── architecture/lifecycle-and-guardrails.md  lifecycle FSM + five guardrail layers
│   ├── architecture/reconciliation.md            Postgres↔Notion, 14 cases, schema prerequisites
│   ├── architecture/memory.md                    provenance-tracked shared memory
│   ├── architecture/permissions-and-intents.md   capability catalog, domain scoping
│   ├── architecture/agent-runtime.md             session lifecycle, capability→tool mapping,
│   │                                             the write-confirmation gate, stickers/images
│   ├── architecture/integrations.md              Service/Action/Provider/Evaluator vocabulary
│   ├── integrations/mcp.md                       batch sync vs live MCP tool access
│   ├── conventions/vendor-adapters.md            anti-lock-in contract; SOLID and DRY applied
│   ├── conventions/typescript.md                 code standards + PR checklist
│   ├── workflows/testing.md                      four test tiers + the mock WhatsApp environment
│   └── workflows/whatsapp-pairing.md             pairing, re-pairing, auth-exhausted recovery
│   (directory-sync.md and google-sheets-setup.md are historical — that pipeline was removed
│   2026-08-13; membership/roles are chat-driven now, tools/roles/)
├── scripts/                   seed-organization.ts, vendor-rocky-proxy.sh, inspect-mcp-tools.ts,
│                              mock-whatsapp.ts, check-pipedream-annotations.ts,
│                              backfill-embeddings.ts, evict-attachments.ts,
│                              seed-retrieval-corpus.ts
├── vendor/rocky-proxy/        @rocky-proxy/* vendored in full (ADR 0010) — no sibling-repo dependency
└── src/                       application (see AGENTS.md's own layout — this file predates
                                Pipedream/automations and is kept only as a rough map) — config/,
                                lib/, db/, transport/, identity/, scope/, embeddings/, attachments/,
                                agent/, tools/{pipedream,connections,roles,memory,archive,
                                automations}/, scheduler/ built; scheduler/'s rule-evaluation half
                                and rules/ still planned
```

## Module boundaries

One-way dependency direction, downward only. Each module has an explicit "must not".

| Module | Owns |
|---|---|
| `config/` | env parsing and validation; the only reader of `process.env` |
| `lib/` | logger, errors, time — depends on nothing internal |
| `db/` | Drizzle schema, migrations, repositories |
| `transport/` | WhatsApp connect/reconnect, auth state, normalisation, send |
| `identity/` | sender JID → capability set; organizations/domains/role tiers; participant sync; chat-driven role management |
| `agent/` | session construction, per-turn capability scoping, persona assembly |
| `tools/` | MCP registration and local tool definitions (`pipedream/`, `connections/`, `roles/`, `memory/`, `archive/`, `automations/`) |
| `scheduler/` | the tick — polls standing automations today; rule evaluation + the speak gate still planned |
| `rules/` | one file per rule — still unbuilt |

## Start here

- **Understanding the constraints** → [`docs/research/platform-research.md`](docs/research/platform-research.md).
  What each platform actually permits, what each service actually costs, and which
  obvious-looking options are dead ends. Every cost and capability claim traces back here with a
  source and a verification date.
- **Understanding the design** → [`docs/architecture.md`](docs/architecture.md).
- **Working on the code** → [`AGENTS.md`](AGENTS.md), then
  [`agents/conventions/typescript.md`](agents/conventions/typescript.md).
- **Deploying, or cutting a release** → [`agents/workflows/vm-deployment.md`](agents/workflows/vm-deployment.md)
  and [`agents/workflows/releases.md`](agents/workflows/releases.md).

## Cost

Roughly **$3–12/month** in infrastructure and third-party services, excluding model usage.
Breakdown in research §24–26.

## Toolchain

TypeScript, ESM, Node >= 24, `pnpm`. `tsup` build, `vitest` tests, `oxlint` + `oxfmt`.
Matches the sibling `rocky` repo.

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm dev
```
