# Project Overview

**Anya** is a WhatsApp-native operations agent for a GDG (Google Developer Group) chapter.
She lives in the chapter's WhatsApp group, coordinates event work, publishes to social
platforms, and reports post-event insight back to the group — proactively, not only when
asked.

She is named after the character from *SPY×FAMILY* and speaks in that voice. The persona is
a presentation layer only; it never touches data (see `agents/product/persona.md`).

The AI engine is **rocky-proxy** (`@rocky-proxy/sdk`), vendored in full into `vendor/rocky-proxy/`
(ADR 0010 — originally a sibling repo at `../rocky`, but unpublished and workspace-only there, so
Anya carries a complete, independently-buildable copy with zero dependency on that repo existing),
which wraps the Claude Agent SDK behind a provider-agnostic session contract.

> **STATUS: implementation in progress.** The floor (`config/`, `lib/`, `db/`), `transport/`
> (phase 2), `identity/` (phase 3 — trigger gate, role resolution, group participant sync,
> multi-group `chapter_groups` — ADR 0013, chat-driven role management — plan 0001 §6b),
> `agent/` + `tools/pipedream/` + `tools/roles/` + `tools/connections/` (ADR 0011 + plan 0003 — stateless per-turn sessions,
> capability→tool mapping, a generalized write-confirmation gate), sticker sending + inbound
> images + `transport/mock/` (ADR 0012), an extensible trigger-rule pipeline
> (`agent/triggers.ts` — mention/command, free same-sender continuation, classifier-judged name-keyword,
> classifier-judged reply-to-Anya, opt-in relevance classifier; ADR 0013, amended 2026-08-15 for
> the two continuation rules), `tools/automations/` + `agent/automation-turn.ts` + a first `src/scheduler/`
> (plan 0004 — standing, chat-created automations: a schedule/event trigger, a narrow-tool-surface
> agent firing, deterministic post-firing sharing), and — **added 2026-08-14, plan 0005 Phases 2
> and 5** — `src/workspace/` + `tools/workspace/` (a persistent, scope-isolated filesystem
> workspace, with backup/restore via `scripts/{backup-workspaces,restore-workspace}.ts`) and
> `src/tools/browser/` (a real, persistent, ambient Chromium profile per scope, via Playwright —
> off by default, `ANYA_BROWSER_ENABLED=true` plus `npx playwright install chromium` on the host)
> and — **added 2026-08-14, plan 0005 Phase 6** — `src/tools/accounts/` (the `McpAccountSource`
> port, with `tools/pipedream/account-source.ts` as its one real adapter, replacing
> `agent/capabilities.ts`'s previously Pipedream-specific `resolvePipedreamSessionTools`) and
> `.claude/skills/` (Claude Code's own Agent Skills discovery, no in-repo loader needed) exist;
> everything above them does not yet. Paths marked *planned*
> below describe the agreed target, not the current tree — **verify a path exists before
> referencing it.**

**Before making changes, read:**
1. `docs/research/platform-research.md` — 27 sections of verified platform research (pricing,
   API limits, legal constraints). Every external cost and capability claim in this project
   traces back to it.
2. `docs/architecture.md` — the proposed system architecture and module boundaries.

## Repository Structure

Repo root:

- `AGENTS.md` - This file. Agent entry point.
- `CLAUDE.md` - Pointer to `AGENTS.md`.
- `README.md` - Human entry point: principles, ADR index, module table.
- `docs/` - Human docs. `architecture.md`, `research/platform-research.md` (27 sections, sourced),
  `decisions/` (ADRs 0001-0017 + template).
- `agents/` - Agent-facing guidance, one page per topic. See `agents/README.md` for the contract.
- `src/` - Application. Module boundaries in `docs/architecture.md` §3.
- `scripts/` - Standalone operational scripts (`pnpm seed:org`, `pnpm vendor:rocky-proxy`,
  `pnpm check:pipedream-annotations` — plan 0003 §7's CI cross-check, diffing
  `tool-classification.ts`'s hand-reviewed overrides against Pipedream's live `tools/list`;
  `pnpm backfill:embeddings` — ADR 0014, backfills `memories.embedding` for rows written before
  embeddings existed; `pnpm evict:attachments` — chat archive retention job;
  `pnpm seed:retrieval-corpus` — seeds fixed memory rows for exercising recall by hand;
  `pnpm backup:workspaces`/`restore:workspace` — plan 0005 Phase 2's per-scope workspace
  backup/restore against R2, since a workspace's files live only on the disposable host VM) —
  outside `src/`'s module boundaries since none run as part of the live process. **Added
  2026-08-14, plan 0005 Phase 7:** `provision-vm.sh` (idempotent, provider-agnostic VM
  provisioning — plain bash against a plain Debian-family box, not AWS-specific IaC, so it applies
  to ADR 0004's AWS target, ADR 0003's Hetzner fallback, or a later chapter-owned box unchanged);
  `health-check.ts` (`pnpm health-check` — real memory/load/disk via `node:os`/`node:fs`, no new
  dependency, CD6; **plus liveness and alerting, added 2026-08-21**, because host resources alone
  demonstrably do not catch an outage — memory/load/disk logged `ok` every five minutes through the
  entire two-hour one. `evaluateLeadership` is the check that does work, and the two obvious
  alternatives were rejected on evidence from that outage rather than on taste: `systemctl
  is-active` was true on most samples (the unit flapped on a 10s restart cycle), and "does the lock
  have a holder" was true for the whole outage (a leaked pooler backend held it with no process
  behind it — the state that looks healthiest and is worst). What discriminates is the *holder's
  last activity*: a live leader re-asserts every 60s, a leaked lock had been idle for hours.
  `ANYA_ALERT_COMMAND` is the notification hook — a shell command, absent-means-disabled, message
  passed in `$ANYA_ALERT_MESSAGE` rather than interpolated, since it carries database-sourced
  values. Deliberately not a vendor: this repo has never chosen one. Deliberately **not** wired to
  `OnFailure=` on `anya.service` either — under `Restart=on-failure` that unit only reaches
  `failed` once the start limit is exhausted, so it would have fired three times in eight minutes
  during the outage while `anya-watchdog` kept clearing it, alerting on the wrong event. The half an on-VM
  command structurally cannot cover — the VM itself being gone — is `ANYA_HEALTH_PING_URL`, a
  dead-man's switch pinged on every run (plain URL on success, `/fail` on failure) so the monitor
  alerts on the *absence* of pings. healthchecks.io, chosen against this codebase's own
  vendor-mortality rule specifically because it is BSD-licensed and self-hostable, so the exit path
  is running the same software rather than re-integrating a different vendor — verified limits and
  sources in `docs/research/platform-research.md` §31. Both values are credentials: the ping URL is
  capability-bearing (holding it lets anyone mark the check healthy) and is never logged); `rotate-broker-key.ts` (`pnpm rotate:broker-key` — re-encrypts every active
  `broker_credentials` row under a new key inside one transaction with a per-row round-trip check,
  CD5's hardest rotation, live-verified against real Postgres).
- `deploy/` - **Added 2026-08-14, plan 0005 Phase 7.** systemd unit templates
  (`__INSTALL_DIR__`/`__DEPLOY_USER__` placeholders filled in by `scripts/provision-vm.sh`, never
  hand-edited post-install): `anya.service` (the main process — `ProtectSystem=strict`,
  `NoNewPrivileges=true`, a real `MemoryMax`, runs as a dedicated unprivileged service user rather
  than root) and `anya-health-check.{service,timer}` (a 5-minute periodic run of
  `scripts/health-check.ts`).
- `vendor/rocky-proxy/` - `@rocky-proxy/{core,claude,claude-cli,codex,sdk}` vendored in full
  (ADR 0010) — unpublished, workspace-only in its own repo, so Anya carries a complete,
  independently-buildable copy rather than depending on the sibling `rocky` repo existing.
- `viewer/` (ADR 0020, added 2026-08-21) - a local, read-only web UI over Anya's own database:
  every stored chat rendered like WhatsApp (text/images/video/audio/documents/stickers, retracted
  messages shown with what they originally said), plus memory records — both scoped to the open
  chat and, via clicking any sender's name, everything stored about that person across every scope.
  A fully separate project (its own `package.json`, its own `pnpm install`) rather than a workspace
  member or a route on the main app — ADR 0001 named "a web dashboard" as the specific trigger for
  treating something as a second deployable, and this is that trigger firing. `server/` (Hono, bound
  to `127.0.0.1` only, no write endpoint of any kind) reuses `src/db/schema.ts` and
  `src/attachments/r2.ts` directly via plain relative imports rather than duplicating either;
  `web/` is a Vite+React SPA. Reads from either the real `DATABASE_URL` or the mock database
  (`scripts/sync-mock-db.ts`) via a live-switchable source selector, with an always-visible,
  loudly-colored banner naming which one is active — the same "mock and real must never be
  confused" reasoning `scripts/sync-mock-db.ts`'s own incident writeup already established, applied
  here to a *viewing* tool instead of a *writing* one. See `viewer/README.md`.
- `.claude/skills/` (plan 0005 Phase 6) - `SKILL.md` files (Claude Code's own Agent Skills
  format — `name`/`description` frontmatter, progressive disclosure), auto-discovered by the
  `claude` CLI from this directory with **no code in this repo doing any loading** — confirmed
  by direct testing against the installed CLI, both with and without `--setting-sources`
  explicitly passed. `agent/turn.ts` needs no changes for a skill to become available; it only
  needs the file to exist under this path when the `claude-cli` provider spawns with this repo
  as `cwd`. One real skill exists today, `research-and-save/SKILL.md` — a workflow tying
  `tools/browser/` and `tools/workspace/` together (navigate-then-read redundancy, summarize
  rather than dump, recognisable filenames, the existing group-scope confirmation rule still
  applies, don't paste research about a real person into the group verbatim). `vendor/rocky-
  proxy/core/src/options.ts` already declares `SessionOptions.skills?: string[] | 'all'` but
  `claude-cli/src/options.ts`'s `buildClaudeArgs` never wires it into a CLI flag — harmless here
  since default discovery doesn't need it, but worth knowing if per-turn skill *scoping* is ever
  wanted (restricting which skills are visible to a given capability set, the way MCP servers
  already are). Claude Code's own `"Skill"` built-in tool — the mechanism a session actually
  calls to invoke one — is deliberately absent from `agent/capabilities.ts`'s
  `DENIED_BUILTIN_TOOLS`, unlike every other built-in tool blocked there; see that constant's own
  doc comment for why leaving it callable is safe.

Application layout — **built** vs *planned*:

- **`src/config/`** - Environment schema (zod). The only reader of `process.env`. `safety.dryRun`
  (`ANYA_DRY_RUN`) is the one real switch here, and is genuinely wired through
  (`agent/permissions.ts`, `agent/turn.ts`, `agent/handle-message.ts` all gate real behavior on
  it). **`safety.shadowMode` (`ANYA_SHADOW_MODE`) and `safety.maxProactivePerDay`
  (`ANYA_MAX_PROACTIVE_PER_DAY`) were removed 2026-08-22** — found, investigating an unrelated
  question, to have been dead since the `src/rules/`/`speak()`-choke-point proactive architecture
  they were built for was scrapped (see `agents/architecture/lifecycle-and-guardrails.md`'s own
  "historical" note): `shadowMode` was read in exactly one place, `src/index.ts`'s boot log, which
  printed "ANYA_SHADOW_MODE is on — proactive output goes to DM" without anything anywhere actually
  redirecting a message to a DM; `maxProactivePerDay` was parsed from env and never read at all.
  Confirmed live against production before deciding this was safe to remove outright rather than
  implement for real: `select * from automations where post_target is not null` returned zero rows,
  so `tools/automations/output-server.ts`'s `post_to_group` had never actually fired — the log
  line's false sense of a global safety net had not yet cost anything. The real safety net for a
  group post was, and remains, `automations.postTarget` — fixed at creation time, only ever set
  once a human approves the automation through its own write-confirmation gate (ADR 0017) — which
  needed no fixing and was never actually threatened by the dead flag's absence.
- **`src/lib/`** - Logger, errors, time. Depends on nothing internal.
- **`src/db/`** - Drizzle schema, migrations, repositories, and leader election. **Leader election
  requires a session-stable connection — never a pooler, and never a recycled one.** Two separate
  defects here caused a two-hour outage on 2026-08-21, both worth knowing before touching
  `connect()`. First, `DATABASE_URL` pointed at Neon's `-pooler` endpoint (which `.env.example`
  recommended at the time): `pg_try_advisory_lock` is *session*-scoped, a transaction pooler does
  not release it when the client disconnects, so it leaked with no process behind it and every
  restart was refused with "another instance holds leadership" — with no second instance anywhere.
  Second, and independent of the endpoint, postgres.js defaults `max_lifetime` to 30-60 minutes, so
  it silently retires a healthy connection on a timer and the lock goes with it; measured directly,
  the lock simply vanishes from `pg_locks` at the rollover with no error. `connect()` now sets
  `max_lifetime: null` (what postgres.js's own internal LISTEN connection does, for the same
  reason). `holdsLeadership()` asks `pg_locks` who holds the key rather than re-calling
  `pg_try_advisory_lock`, which is re-entrant and so reported health in exactly the case it existed
  to detect; `describeLockHolder()` names the holder so a refusal is diagnosable;
  `looksLikeConnectionPooler()` fails the boot on a recognisable pooled URL and is explicitly a net
  rather than a guarantee (a PgBouncer on 5432 or an RDS Proxy passes it). Ordinary scripts are
  fine pooled and are not gated — only `src/index.ts` takes the lock.
- **`src/transport/`** - WhatsApp connection, session persistence, inbound normalisation, outbound
  send. `WhatsAppTransport` port in `types.ts`; the `zaileys` adapter is the only place that
  library may be imported (`.oxlintrc.json`-enforced); a `fake` adapter backs the shared contract
  suite. `repository.ts` persists both directions — `recordInboundMessage` and
  `recordOutboundMessage`, the latter attributing Anya's own replies to `ANYA_CONTACT_JID` (a
  synthetic JID: the port exposes no self-identity, and the bot's real JID is a phone number
  nothing here needs to store) so `agent/history.ts` shows a conversation rather than a monologue.
  **Fixed 2026-08-22, plan 0009 Phase 1, a real production incident**: an operator @-mentioned Anya
  directly in the Main Chapter Group ("remember this @196001486884935") and she never replied —
  root-caused to `isMentioned` (`normalise.ts`) reading 1:1 from zaileys' own `isTagMe`, which
  compares only `selfJid` (phone-JID form) against each raw mention — structurally unable to match
  a mention in `@lid` form, WhatsApp's privacy-preserving pseudonym address space introduced by its
  2024 LID migration, distinct from and never translatable to the phone-JID space by string
  normalization alone. Confirmed via `messages.raw_payload` (`isTagMe: false` despite an
  unambiguous tag) and corroborated by an independently-filed, structurally identical bug against a
  *different* WhatsApp bot framework (OpenClaw #11758) — a general Baileys-ecosystem pitfall, not a
  zaileys quirk. `transport/zaileys/index.ts`'s `client.on("connect", ...)` now captures both
  `me.id` (`selfJid`) and `me.lid` (`selfLid`, present on the connect event's own `Contact`-shaped
  payload but never exposed on the per-message `MessageContext` zaileys hands to
  `client.on("message", ...)` — has to be captured once at connect time and threaded through,
  falling back to a live `client.pnToLid()` call mirroring the already-proven `#54`
  `group_participants` precedent when `me.lid` is absent), into module-level state read fresh on
  every message. `normalise.ts`'s `toInboundMessage` gained a third, defaulted parameter
  (`selfIdentity`) and computes `isMentioned` as `ctx.isTagMe ||` a normalized-set membership check
  against both `selfJid` and `selfLid` — a *set*, not a single `mentions.includes(selfLid)` check,
  after a review pass caught that zaileys' own mention array is already `lidMap`-substituted (raw
  lid → phone JID, when a mapping happens to exist), so a lid-form mention isn't guaranteed to
  *stay* lid-form by the time it's read; `ctx.isTagMe` is kept in the OR as belt-and-suspenders
  against exactly that uncertainty. Normalization here (`normalizeJidLike`, a small local
  device-suffix strip, `<user>:<device>@<domain>` → `<user>@<domain>`) is a **within**-address-space
  operation — the same one zaileys' own `isTagMe` already performs via `jidNormalizedUser` for the
  phone-JID case — never the cross-space translation that structurally cannot be done without a
  live lookup; a first draft of this fix's own doc mistakenly conflated the two and claimed
  normalization was unnecessary, corrected before any code shipped. Reimplemented locally rather
  than importing baileys' own `jidNormalizedUser` directly, since `baileys` is zaileys' transitive
  dependency, not this repo's own (AGENTS.md's "do not add a dependency without recording why").
  Live-verified the same day, on the real production AKM group: the adjacent reply-quote-to-Anya
  mechanism (a structurally similar lid-aware check, `resolveReplied`'s own `Sa()`, already checking
  both `selfJid` and `selfLid` inside zaileys — never broken, just never previously observed live)
  correctly engaged its classifier for a real reply-quote targeting one of Anya's own `@lid`-attributed
  messages — `journalctl`'s `"agent: reply-to-Anya rule evaluated"` line, `triggered: false` because
  the classifier correctly judged a bare "yo" too generic to warrant a turn, not because the
  mechanism failed to engage. Same-sender continuation (`isContinuationOfAnyaReply`) was confirmed
  unaffected by this whole bug class — it compares `messages.senderJid` between two stored rows,
  never Anya's own identity, and a direct production query found 0 of 5,357 stored messages ever
  had a `@lid`-form `sender_jid`. **Post-deploy correction, same day**: the first real production
  connect logged `selfLid: "196001486884935:2@lid"` — baileys' own `me.lid`, for this account's own
  connecting device, carries a device suffix, contradicting a pre-deploy sample of *other* people's
  lid values (446 `senderLid` rows, every `group_participants` lid row, 2000 mentions — zero
  colons) that had wrongly generalized to "lids never carry one." The fix itself was unaffected —
  `normalizeJidLike` was written generically, not scoped to one domain, precisely because that
  sample was known to be incomplete evidence — but the code comment overclaiming it was corrected
  the same day, with a regression test locking in the real observed shape. **End-to-end confirmed
  against real traffic the same day**: two real `@`-mentions of Anya in the AKM group both
  correctly fired `rule: mention_or_command` (`isTagMe` still `false`, as expected — the corrected
  `isMentioned` check is what catches it) and produced a real reply — the actual originally-reported
  incident, closed. Full investigation, the 13-row best-to-worst scenario matrix, and the
  explicitly-scoped-out Phase 2 (resolving *other* people's `@lid` mentions to names, for
  readability — a separate, larger feature, deliberately not bundled with this fix) are
  `docs/plans/0009-lid-mention-and-identity-resolution.md`.

  **Fixed 2026-08-23, plan 0007 (`docs/plans/0007-outbound-reply-quotes.md`) scenario 19, a real
  forgery path left open when the outbound reply-quote send path shipped**: `InboundMessage
  .repliedTo`'s resolved `isFromMe`/`text` are the resolving transport's own claim, and on a
  message-store miss (the common case here — `createClient` configures none) zaileys resolves both
  straight from the quoting message's own wire `contextInfo`, which its sender fully controls — a
  sender could forge "Anya said X" with no @mention and no command. `normalise.ts`'s
  `extractRepliedToAccessor` stays a pure transport function (no DB) but now also extracts
  `quoteKey` — the *quoted* message's own real key, reusing `extractReadReceiptKey` as-is against
  the resolved context (`MessageContext`-shaped like any other). The actual verification is one
  layer up: `transport/repository.ts`'s new `resolveGenuineReplyAuthorship(db, chatId, quoteKey)`
  correlates that key against `messages.quoteKey` — ground truth this codebase itself recorded —
  and returns `null` (never a fallback to the wire) when nothing matches. Two consumers needed it:
  `agent/triggers.ts`'s `createReplyToAnyaRule` (the trigger decision — an unverified claim never
  fires the rule) and `agent/turn.ts`'s render path (`buildTurnPrompt`/`buildRepliedToLine`, which
  states a self-quote as fact to the model *regardless of which trigger fired* — the actual risk
  the plan's own §8 flagged, since fixing only the rule would have left this wide open the moment
  any other trigger fired on a message that also carried a forged self-quote). An unconfirmed claim
  degrades to "someone else's message" — text kept, since it's still a real quote of *something*
  and already passes through `quoted()`'s escaping — never dropped, never trusted as Anya's own.
  `transport/mock/index.ts`'s accessor grew a matching `quoteKey` so the fix stays exercisable via
  `pnpm mock:whatsapp`. Live-verified against real Postgres (`turn.live.test.ts`'s "reply-quote
  authorship verification (plan 0007 scenario 19)"): a forged self-quote with no matching row
  renders as someone else's message; a genuine one renders using the row's own recorded text, not
  whatever copy the wire carried.
- **`src/identity/`** - `trigger.ts` (the trigger gate: `isMentioned || isCommand`, zaileys computes
  both from the raw signal, no string-matching here); `capabilities.ts` (the fixed `CapabilityKey`
  catalog + `resolveCapabilities`, a DB read unioning a contact's non-revoked grants, org-wide and
  domain-matching — ADR 0008); `role-authority.ts` + `roles-repository.ts` (plan 0001 §6b —
  chat-driven role granting, behind `tools/roles/`: `loadBestRankForDomain`/`canAssignRank` enforce
  Discord's copied rule, strictly below never equal, and — the rule this pair exists for —
  authority is re-resolved against the **action's own named target**, never the chat's ambient
  domain, since `resolveCapabilities` alone answers "which tools exist for this turn" and says
  nothing about a target a tool call names explicitly; `roles-repository.ts`'s `bulkGrantRole` is
  additive-only and idempotent by construction, never demoting, and `bulkRevokeRole` only ever
  touches `source: "manual"` rows, so a chat-driven revoke can never fight the next scheduled
  directory sync); `access.ts` (`resolveAccess` — the organiser-DM bypass, then
  delegates). **Added 2026-08-16, a real mechanism, not a cosmetic label**: `config.whatsapp
  .creatorJids` (`ANYA_CREATOR_JIDS`, `AccessContext.isFromCreatorJid`) gets the identical
  unconditional full-`CAPABILITY_KEYS` bypass the organiser DM gets, in `resolveAccess`'s same
  `if` — but a creator is strictly senior to the organiser DM, not merely equal to it:
  `tools/roles/server.ts`'s `checkAuthority` also skips both its capability check and its rank
  check entirely for a creator (`callerIsCreator`, threaded from `AgentTurnInput.isCreator` through
  `turn.ts`'s `startRolesToolServer` call), which the organiser DM does NOT get. This closes a real,
  verified bootstrapping gap: the organiser DM has no `role_grants` row of its own, so
  `checkAuthority`'s own independent re-derivation of `manage_roles` already fails there — it never
  consults `resolveAccess`'s already-resolved capability set — and even had it not,
  `role-authority.ts`'s `loadBestRankForDomain` returns `null` for it too, so `canAssignRank(null,
  ...)` always refuses regardless: two independent reasons the organiser DM structurally cannot
  grant the very first role tier through chat, in a fresh organization (corrected 2026-08-16 — this
  paragraph originally named only the rank check; see ADR 0018's own added correction for the full
  trace). A creator can, by design, since this is exactly the bootstrapping case the mechanism
  exists to solve. Deliberately separate from
  `organizations.creatorContacts` (unchanged, still presentation-only — the "Creator" honorific
  in `context.ts` and the mention-free DM trigger bypass in `handle-message.ts`, never a
  capability): a phone number in `creatorContacts` says nothing about what someone may *do*, and
  conflating the two would have silently handed real authority to whoever a prior, purely
  cosmetic decision happened to name. No DB migration — `ANYA_CREATOR_JIDS` is config, read the
  same defensive way `ANYA_ORGANISER_DM_JID` already is, so it keeps working even before an
  organization is seeded or the grants table is empty; `organization.ts` (`getOrganization` — finds the deployment's one org row);
  `organization-profile.ts` + `organizations/*.ts` (typed per-org config: domains, tiers, capability
  maps, groups) loaded by `scripts/seed-organization.ts` via `seed-profile.ts`
  (`seedOrganizationProfile` — upserts by natural key; `groups` additionally *converges*, deleting
  any `chapter_groups` row the profile no longer lists, since a stale row is a live destination the
  config file no longer mentions. An omitted `groups` key manages nothing; `domains`/`role_tiers`
  stay additive because deleting one would cascade into `role_grants` — ADR 0013 amendment);
  `sync.ts` (`syncGroupParticipants` — upserts
  `waAdmin` only; **no longer** auto-promotes anyone — fully custom tier names mean there's no fixed
  tier left to promote to, see ADR 0008); `groups.ts` (`getChapterGroups` — every WhatsApp group
  configured for an organization, keyed by JID, each optionally domain-tagged — ADR 0013, replaces
  a single `WHATSAPP_GROUP_JID`). `src/index.ts` wires these onto `transport.onMessage`,
  feeding the resolved capability set into `agent/runTurn` for a real model turn.
- ~~`src/directory/`~~ **removed 2026-08-13 (plan 0003).** ADR 0009's Google Sheets sync pipeline —
  the `DirectorySource` port, `google-sheets/`, `llm/`'s fuzzy domain/role matching, `matched-row.ts`,
  `plan.ts`'s reconciliation diff, `reconcile.ts`, and `scripts/sync-directory.ts` — is gone entire
  ly. Membership and role management are chat-driven now (`tools/roles/`, plan 0001 §6b), and
  `directory_profiles`/`role_grants` are operator-managed tables rather than a synced desired state.
  **`phone.ts` survived**, moved to `lib/phone.ts` unchanged: chat-typed onboarding still needs
  deterministic E.164 normalisation (`libphonenumber-js`, no LLM — ADR 0009's own reasoning for
  keeping phone parsing away from the model applies exactly as much to a chat-typed number as it did
  to a spreadsheet row), and it depended on nothing else in the removed module.
- **`src/scope/`** (plan 0001 Phase 1-3) - the one shared visibility vocabulary `memory/`,
  `archive/`, `tools/pipedream/`, and `tools/automations/` all reason about, instead of each
  hand-writing its own predicate (they had already drifted from each other before this existed —
  an organiser saw only `private`-scope memories but an entirely unfiltered archive). `types.ts`
  defines `TurnScope` (where a message arrived — dm/group, `deriveTurnScope`'s the only
  constructor), `ResourceScope` (a row's audience — private/group/organisers/internal),
  `GrantSubject` (who a share names — person/role/group), and the serialized column form;
  `visible.ts`'s `visibleTo`/`isEntitled`/`roomAllows` is the one predicate every scoped read now
  calls; `grants.ts`'s `insertGrant` is the one function every share now writes through
  (`scope_grants`, polymorphic over `resourceKind: "memory" | "message" | "workspace"`), enforcing
  the widen-to-a-group-you're-not-in attenuation rule reused by `tools/connections/` and
  `tools/automations/` alike; `share.ts`'s `shareMemory` is memory's own entry point into it;
  `audience.ts` describes a resource's current audience back to a person in plain language. A
  barrel (`index.ts`) is the only import surface — nothing outside this module reaches into
  `types.ts`/`derive.ts`/`visible.ts` directly.
- **`src/workspace/`** (plan 0005 Phase 2) - a persistent filesystem workspace, one per
  `ResourceScope` (not per person or per turn — `workspaces` table, `getOrCreateWorkspaceId`),
  sharable via `scope_grants` exactly like a memory. `paths.ts`/`store.ts` do real path-traversal
  and quota enforcement (real symlink resolution via `fs.realpath`, not just string checks —
  verified against a real bug class); `access.ts`'s `canAccessWorkspace` reuses
  `scope/visible.ts`'s `visibleTo` plus a `grantedIntoGroup`-equivalent room-widening check the
  generic predicate alone doesn't provide; `scope.ts`'s `ambientWorkspaceScope` maps a turn to its
  own default workspace (a DM's private one, or the current group's shared one); `backup.ts` +
  `scripts/{backup-workspaces,restore-workspace}.ts` snapshot a scope's files to the same R2 bucket
  `attachments/` uses, since the workspace directory lives only on the disposable host VM (ADR
  0004) with nothing else durable behind it. `tools/workspace/server.ts` is the MCP tool-server
  layer (`list_files`/`read_file` read, `write_file`/`delete_file` write-confirmation-gated),
  defaulting to a turn's ambient workspace with an optional scope selector
  (private/group-by-label/organisers) to reach a shared one, and refusing to expose
  `tools/browser/`'s reserved `.browser-profile` subdirectory through any of its four tools.
- **`src/tools/browser/`** (plan 0005 Phase 5) - twenty tools on one profile. Read tier:
  `navigate`/`read_page`/`screenshot`/`scroll`/`wait_for`/`go_back`/`go_forward`/`list_tabs`/
  `switch_tab`/`hover` (`tool-classification.ts`'s `READ_TOOLS` is the authority for this split —
  check it, not this list, if the two ever disagree).
  Write tier (confirmation-gated): `click`/`type_text`/`press_key`/`select_option`/
  `new_tab`/`close_tab`/`upload_file`/`save_page_text`/`clear_browser_session`, plus
  `evaluate_js` — the one tool classified `"write"` *unconditionally*, even in a private scope
  where every other read-tier tool is ungated, since arbitrary JS can bypass every other tool's
  own boundary. **Added 2026-08-20**: `read_page` takes a `fromChar` offset and `save_page_text`
  writes a whole page to the scope's workspace file, closing a real dead end — text past
  `MAX_PAGE_CHARS` (6,000) was previously unreachable by any ordinary reading tool, so "read that
  page and tell me what it says" silently became "read the first 6,000 characters" with the model
  given no signal it held a fragment (found on a real page rendering 9,212 characters, so the cap
  bit immediately). The same pass had to fix `tools/workspace/server.ts`'s `read_file`, which had
  the identical dead end one layer down (`MAX_FILE_CHARS`, 8,000, no offset) and would otherwise
  have handed the fragment straight back after a full-page save; both now share
  `lib/text-slice.ts`'s `sliceWithContinuation`, since two copies of that arithmetic is exactly
  how the two layers diverged. `.claude/skills/research-and-save/SKILL.md` was amended in the same
  pass — its "save a summary, not the raw page" default stands, with `save_page_text` named as a
  narrow exception (full wording is the point, not the facts in it), because otherwise the skill
  and the new tool description contradicted each other inside the same turn. Runs on a real,
  persistent,
  ambient Chromium profile per scope via Playwright's `chromium.launchPersistentContext` — never
  broker-injected credentials; a human logs in themselves, the same way they would in their own
  browser, and the login state simply carries over between turns. The profile lives at a reserved
  path (`profile.ts`'s `browserProfileDir`) *inside* that scope's own `src/workspace/` directory,
  reusing its scope isolation, quota, and `canAccessWorkspace` entitlement check rather than a
  second access-control system. One real difference from every other tool-classifier in this
  codebase: `tool-classification.ts`'s `classifyBrowserTool` takes the target scope, not just the
  tool name — a group-scope profile confirms *every* action, including a bare read, since it's a
  shared, credential-bearing session; a private-scope profile confirms only the state-changing
  ones. No cross-scope selector for v1 — a group profile is always human-created, never by Anya,
  so there's no natural "reach a group's profile from a DM" case yet to support. Off by default
  (`ANYA_BROWSER_ENABLED`) since it requires a real Chromium binary on the host
  (`npx playwright install chromium`), not just a missing credential.

  **`context-registry.ts`, added 2026-08-22, closes a real, live-verified bug**: a real operator
  report ("why does the browser tab keep closing on me") turned out to be neither a Chromium crash
  nor OS-level flakiness — confirmed directly against production `journalctl`, not assumed
  (zero OOM kills, memory holding 31-37% throughout, every `navigate` call succeeding) — but a
  genuine architecture collision. `startBrowserToolServer` used to own its `context` in a variable
  scoped to one call, and `turn.ts` closed the returned handle unconditionally at the end of every
  turn (ADR 0011 §1: one fresh session per turn, never resumed) — so a brand-new Chromium process
  launched, and the previous one was killed, on *every single turn* that touched the browser
  (confirmed live: six distinct `chromium_headless_` process launches, visible as six separate
  `dbus-daemon` "Activating via systemd" lines, inside one real 15-minute DM). That collides head-on
  with the write-confirmation gate: any browser action needing a human's "yes" (`evaluate_js`,
  `click`, `type_text`, ...) necessarily spans at least two turns — the turn that asks, and the turn
  that receives the reply — so by the time "yes" arrived, the tab it was meant to act on was already
  gone. The real DM this was traced against shows the failure mode exactly: `navigate`, ask to
  confirm `evaluate_js`, "yes" → tab gone, re-navigate, ask again, "yes" → tab gone again, a third
  time the confirmation itself didn't survive the reload — three genuine round trips, zero successful
  runs.

  `context-registry.ts`'s `createBrowserContextRegistry` is the fix: one real instance, constructed
  once at boot (`src/index.ts`) and threaded through `RunTurnDeps.browserContextRegistry` — never per
  turn — holding a live `BrowserContext` per scope (keyed by `browserProfileDir`'s own path) that
  survives until either an idle timeout closes it (`config.browser.idleTimeoutMinutes`, default 20 —
  deliberately double `agent/confirmation.ts`'s own 10-minute confirmation window, so a still-open
  confirmation is never itself the reason a context disappears) or something explicitly evicts it
  (`clear_browser_session`, which now evicts the registry entry rather than closing a local
  variable). `startBrowserToolServer`'s own `close()` now only tears down that turn's MCP
  transport/HTTP listener, never the browser itself. A hard cap
  (`config.browser.maxConcurrentContexts`, default 5) refuses opening an *additional* context —
  never blocks reusing an existing one — since this typically runs on a single-CPU, ~4GB VM and a
  headless Chromium instance is real, non-trivial memory. Read-tier tools (`read_page`, `list_tabs`,
  ...) gained a real, related fix in the same pass: they correctly never auto-launch a browser (a
  read from nothing makes no sense), but used to check only whether *this turn itself* had already
  called `ensureContext()` — so `read_page` said "nothing is open, use navigate first" even when a
  real tab from a prior turn was still there, simply because nothing this long-lived existed yet to
  let it persist that long. They now check the registry's own `peek()` first. `src/index.ts`'s
  shutdown sequence calls `closeAll()` so a restart doesn't leak a live Chromium process per scope
  that happened to be mid-conversation. Live-verified end to end
  (`server.live.test.ts`'s "keeps the SAME live tab open across two separate turns" — confirmed
  failing with the exact real-world symptom, "Nothing is open... use navigate first," when run
  against the pre-fix code, and passing after) — the strongest evidence available short of the real
  WhatsApp conversation itself.

  **Code review of that same fix, same day, caught two more real bugs it had introduced** — both
  from one root cause: the first version cached the acquired registry handle in a turn-local
  `activeHandle` variable, reasoning "avoid re-querying the registry on every call." Two things
  broke because of that cache. First, if the underlying context died *mid-turn* — idle-reaped, or
  the Chromium process crashing out-of-band, exactly what the registry's own `context.on("close",
  ...)` listener exists to notice — every later browser-tool call in that same turn kept using the
  now-dead reference instead of falling back to "Nothing is open yet," surfacing a raw Playwright
  error (`browserContext.newPage: Target page, context or browser has been closed`) instead.
  Second, and more ironic given what this whole fix exists to prevent: the registry's idle timer is
  only supposed to be refreshed by real activity (every `peek`/`acquire` call touches it), but a
  cached `activeHandle` meant only the *first* browser-tool call in a turn ever actually touched it
  — a turn making several calls spread out near `idleTimeoutMinutes` apart could get idle-evicted
  mid-turn despite being genuinely active the whole time, a milder recurrence of the exact bug this
  file exists to close. Fixed by removing the cache entirely — `getActiveTabIndex`/
  `setActiveTabIndex`/`existingContext`/`ensureContext` all re-consult
  `input.contextRegistry.peek`/`acquire` on every single call rather than trusting a local variable
  to still be accurate, since the registry's own `Map` lookup is cheap in-process work with no I/O,
  so there was never a real performance reason for the cache in the first place. Live-verified: a
  new test ("fails gracefully — not by throwing — when the context dies mid-turn, and heals on the
  next call") simulates the mid-turn death directly via `evict` and confirms both halves — the very
  next call in the same MCP session degrades to the ordinary message rather than throwing, and a
  fresh `navigate` afterward heals cleanly. Confirmed this test actually catches the regression by
  running it against the pre-review-fix code first (it fails with the raw Playwright error above)
  before confirming it passes after.
- **`src/embeddings/`** (ADR 0014) - the `Embedder` port, one method (`embed`), 512 dimensions
  (`EMBEDDING_DIMENSIONS`, chosen over the model's 1,536 default to bound Neon's free-tier storage
  cost — changing it invalidates every stored vector). `openai/` is the only real adapter
  (`text-embedding-3-small`); `fake/` backs tests. Returns `null` on any failure, never a throw and
  never a zero vector — a zero vector would rank every row as equally similar, which is worse than
  no signal at all; recall degrades to full-text plus trigram when this returns `null` or
  `OPENAI_API_KEY` is unset, never a required credential.
- **`src/voice/`** (plan 0005 Phase 8, shipped 2026-08-14) - the `Transcriber` port, one method
  (`transcribe`), same three-piece shape as `embeddings/` (`openai/` real adapter, `fake/` test
  double). `openai/index.ts` calls `whisper-1` — chosen over OpenAI's own stated "recommended"
  `gpt-4o-transcribe` specifically because only `whisper-1`'s response reports a real
  `usage.seconds` duration (the newer models report token counts only), which this codebase needs
  for both the length-cap disclosure and per-minute cost accounting; relative transcription
  *accuracy* between the models was not independently verified. Two real bugs were caught by
  running this file's own code against the live API rather than trusting docs or a single curl
  check: WhatsApp's real `audio/ogg; codecs=opus` voice-note format is accepted by all three
  transcription models despite OpenAI's docs omitting ogg/opus from their listed formats, but the
  API rejects the codec parameter specifically (`400 Unrecognized file format`) — fixed by
  `stripMimeTypeParameters`, which sends the base MIME type to OpenAI while every other use of
  `mimeType` in this codebase keeps the full, accurate value. `turn.ts`'s `resolveVoiceNote`
  transcribes lazily — only once the trigger gate has already decided to run a turn, the same
  timing `InboundImage.download()` already established — then treats the transcript exactly like
  typed text for every downstream purpose (the pending-confirmation classifier, the prompt itself,
  recall's embedding, memory extraction), per `docs/plans/0001-unified-scope-model.md` §4.2's
  already-settled 2026-08-13 reversal of the credential-extraction guard: a transcript gets no
  special treatment beyond what typed text already gets. `transport/repository.ts`'s
  `updateMessageBody` overwrites the archived row's placeholder body with the real transcript after
  the fact, so a later chat-archive read sees real words, not `"[sent an audio message]"` forever.
- **`src/attachments/`** - the `AttachmentStore` port: `put`/`get`/`delete` only, deliberately not a
  generic bucket client. `r2.ts` (Cloudflare R2, S3-compatible) is the only file allowed to import
  `@aws-sdk/client-s3` (`.oxlintrc.json`-enforced); `get` returns `null` for an evicted or
  never-stored key rather than throwing, since a missing attachment is ordinary, expected state,
  not a failure — the chat archive's own "honestly I can't find it" answer depends on that
  distinction. `repository.ts` is the `attachments` table read/write surface backing the chat
  archive's captured media.
- **`src/agent/`** - `turn.ts` (`runTurn` — one fresh rocky-proxy session per turn, never resumed,
  ADR 0011 §1); `rocky/` constructs `RockyProxy` with `[ClaudeCliProvider, ClaudeProvider]`, never
  `CodexProvider` (ADR 0010), and resolves which one a turn actually uses once at boot
  (`resolveDefaultProvider` — `claude-cli` if this device has a usable session, checked via **both**
  `isAvailable()` (is the binary on PATH) and `auth.status()` (is it logged in), since
  `auth.status()` alone answers `true` from `ANTHROPIC_API_KEY` without ever looking for the
  binary; else `claude` if `ANTHROPIC_API_KEY` is configured, else a loud
  `NoUsableClaudeProviderError` at startup rather than a confusing failure on the first message —
  ADR 0010 addendum). **Added 2026-08-19, closes a codebase-wide gap, not a `use_shell`-specific
  one**: `checkClaudePermissionMode` (`UnsafeClaudePermissionModeError`) additionally refuses
  `claude-cli` outright — never a silent fallback to the API-key provider, since that would
  silently swap billing as a side effect of a safety check — when the Claude Code identity Anya
  would authenticate as has `permissions.defaultMode` set to `"auto"`/`"acceptEdits"`/
  `"bypassPermissions"`, **or** a populated `autoMode.environment` block (a second, separate
  auto-mode mechanism, found only because the first check alone still let a real bypass through on
  a different real account). Found chasing why `Bash`'s write-confirmation gate was investigated
  as maybe-unfired (see `exec-sandbox.ts`'s own notes above): verified directly against the raw
  stream-json protocol, with a registered `canUseTool` handler that unconditionally denies
  everything, that BOTH a real `Bash` call and a real MCP tool call (a bespoke in-process test
  server, unrelated to any real Anya server) ran to completion with **zero** `control_request`
  frames ever sent by the CLI under either mechanism — not merely answered wrong, never asked at
  all. This means the finding is not "Bash specifically lacks confirmation" but "this codebase's
  entire `pending_confirmations` write-confirmation architecture (ADR 0011 §5) can be silently
  bypassed for *any* write-classified tool, MCP or native, whenever the ambient Claude Code account
  has either form of auto-mode configured" — exactly the risk `ANYA_CLAUDE_CONFIG_DIR` already
  existed to isolate against, except nothing previously verified the identity it resolves to (set
  or not) actually has a safe mode. Confirmed live end to end: with this repo's own `.env` exactly
  as checked in (`ANYA_CLAUDE_CONFIG_DIR` blank), a real `pnpm exec tsx src/index.ts` boot on the
  machine this was built on failed loudly with this exact error — before the fix, that same boot
  would have started fine and run every turn with the confirmation gate silently inert. A
  lower-precedence override (`--settings`/`providerOptions.settings` setting
  `permissions.defaultMode` back to `"default"`) was tried and does not work when the ambient
  account's own settings already say otherwise — the only reliable lever is which identity
  (`CLAUDE_CONFIG_DIR`) is used at all, which is exactly what this check gates. Disclosed, not
  chased further: this checks the two mechanisms found and live-verified; a future CLI version
  adding a third would need a matching update, the same disclosed-gap posture already taken
  elsewhere rather than a completeness claim this investigation can't back. **Amended the same
  day, adversarial review of this exact commit before merge**: a boot-time-only check leaves a
  real staleness window open when `ANYA_CLAUDE_CONFIG_DIR` is unset — the effective identity then
  resolves *live*, every turn, from `CLAUDE_CONFIG_DIR`/claude-profiles state
  (`resolveClaudeConfigDir`/`readActiveProfileDir` re-read a `.default` file from disk on every
  call), so a profile switch or a later `/auto-mode-setup` run after boot would silently reopen the
  exact bypass this check exists to close, with nothing to catch it before restart. Closed by
  re-running the identical check every turn in `turn.ts` (`RunTurnDeps.checkClaudePermissionMode`,
  overridable for tests the same way `resolveDefaultProvider`'s own `checkPermissionMode` parameter
  already is) — affordable specifically because, unlike `isClaudeCliUsable`'s real `claude auth
  status` subprocess spawn, this is a synchronous local file read, cheap enough to redo every turn.
  Skipped for the direct `"claude"` provider, which this mechanism does not apply to (its Agent SDK
  path calls `canUseTool` in-process, no separate CLI subprocess whose settings.json could
  interfere — verified directly). Fails **closed**, deliberately the opposite of the usage-cap
  check beside it in `turn.ts` — a metering hiccup silencing Anya is an acceptable cost, a
  config-read hiccup silently reopening this exact bypass is not. `isClaudeCliUsable`'s
  `auth.status()` check (found in code review,
  2026-08-15, alongside the incident below) additionally needs a *real* subscription, not just any
  key: the vendored controller reports `authenticated: true` from `ANTHROPIC_API_KEY`'s mere
  presence *before ever checking the binary's real login state*, so a device with a key but no
  actual `claude auth login` would previously have resolved to `claude-cli`, then had that key
  stripped by the fix below, leaving the session with nothing to authenticate with at all instead
  of correctly falling through to the direct `claude` provider. Closed without a further vendor
  patch: the probe temporarily clears `process.env.ANTHROPIC_API_KEY` before constructing a fresh
  `ClaudeCliProvider` (whose auth controller captures that env var once, at construction), forcing
  a genuine, key-independent check of the real subscription state, restoring the env var
  immediately after (`finally`, before any `await`). ~~`rocky/index.ts`'s `resolveFallbackProvider`~~ (plan 0005 Phase 8, shipped
  2026-08-14, **removed 2026-08-15**) used to retry a turn once against `"claude"` (the direct
  API-key provider) whenever `claude-cli` produced zero reply text. Removed the same day it was
  traced as one of two stacked causes of a real incident — `claude-cli` sessions billing against
  API credits instead of the subscription, surfacing as a confusing "credit balance too low"
  failure on a provider explicitly chosen to avoid that. **Full root cause, both halves verified
  live**: (1) a spawned `claude-cli` subprocess inherits this process's full environment
  (`vendor/rocky-proxy/core/src/profile.ts`'s `withClaudeProfile`), so a real `ANTHROPIC_API_KEY`
  in `.env` reaches it regardless of which provider Anya's own code "chose"; and (2) upstream
  `ClaudeCliProvider.createSession` (patched — see `vendor/rocky-proxy/README.md`'s patch-tracking
  list) *also* unconditionally re-injected that same key into the session's `env` on top of
  anything a caller set, clobbering the first fix attempted for (1) before the second half was
  found. **Fixing (2) alone changes nothing** — (1) alone still leaks the key straight through.
  `turn.ts`'s `sessionEnv` now explicitly overrides `ANTHROPIC_API_KEY` to `""` for a `claude-cli`
  session (closing (1)), which only actually holds now that (2) no longer overwrites it — verified
  with a real, empty-balance key restored in `.env`: the session reported
  `account.apiKeySource: "none"` and completed successfully on the subscription. Retrying with a
  different provider was *also* removed regardless (operator decision: never cross billing paths
  within a turn), since a fallback to `"claude"` would still legitimately need this key and a retry
  masks a first-attempt failure rather than explaining it. `automation-turn.ts`'s firings get the
  same `sessionEnv` treatment (they construct a `claude-cli` session identically), on top of
  already having no fallback provider at all — the same operator boundary that already keeps
  automations off the interactive tool surface; `capabilities.ts` maps the resolved `CapabilityKey` set onto
  `{ mcpServers, allowedTools }` in two layers (server omission, then `allowedTools` restriction —
  ADR 0011 §3), and its `resolveDisallowedBuiltinTools` (plan 0005 Phase 4) is the one place a native
  CLI tool is ever selectively re-enabled — `"Bash"`, only for a turn holding the new `use_shell`
  capability, never globally; `exec-sandbox.ts` builds that turn's real, settings-file-delivered
  Claude Code sandbox (`code.claude.com/docs/en/sandboxing`, verified 2026-08-14) plus the session env
  it masks against — `broker_credentials.allowedHosts` (a small schema addition) names which
  hostnames a stored credential's real value may be proxy-injected into for an HTTP(S) call the
  sandbox's own TLS-terminating proxy sees; the plaintext otherwise lives only in Anya's own process
  env, same trust boundary as every other secret here, never in the sandboxed process itself. Shipped
  and live-tested (`exec-sandbox.live.test.ts`, real Postgres/pgcrypto) as of 2026-08-14. **Resolved
  2026-08-19** — plan 0005 Phase 4's long-open finding ("the model declines to ever attempt `Bash`
  even though it is verifiably present and permitted") was a correct diagnosis of a real
  model-behavior problem, and the fix is `exec-sandbox.ts`'s `buildShellInstruction()`, a
  system-prompt carve-out `turn.ts` injects only for a turn actually holding `use_shell`. Measured
  against the real CLI with the real persona, using `uname -a` so a fabricated answer could not
  pass: **0 of 6** trials called `Bash` without it, **4 of 4** with it, and **3 of 3** still
  correctly refused when the capability said `no`. Permission mode and the sandbox settings were
  each ruled out by direct A/B first — none of them were the cause. Verified end to end through
  `pnpm mock:whatsapp`: Anya returned this machine's exact kernel string. Two things worth carrying
  forward. The anti-fabrication clause in that instruction is load-bearing, not decoration — on one
  of the rare pre-fix turns where she did not refuse, she instead *claimed* a command had run and
  invented its output, then retracted it a turn later unprompted. And her own refusals are archived
  in `messages` like any other reply, so `history.ts` feeds them back as context on later turns and
  she stays consistent with them: a chat that has already accumulated refusals keeps refusing even
  after the underlying cause is fixed, which is worth knowing before concluding a capability fix
  did not work. **Secret-file reads closed 2026-08-19** (`secretBearingCwdPaths`): the env-var
  stripping above was measurably near-useless on its own, because the `claude-cli` provider passes
  no `cwd`, so a sandboxed command ran *in this repository* and could simply read `.env` (verified:
  160 readable lines). The sandbox's default boundary is cwd *containment* — a `/tmp` write really
  is blocked — which is a different property from secret protection, and was being relied on for
  both. Fixed with `sandbox.credentials.files` `mode: "deny"` over `.env`, `WHATSAPP_SESSION_DIR`
  (the live WhatsApp login — reading it is account takeover, not merely a leak), the workspace root
  (`ANYA_WORKSPACE_ROOT_DIR`), and `ANYA_CLAUDE_CONFIG_DIR` when actually configured. **First
  version of this fix (same day) omitted the workspace root entirely** — caught by an adversarial
  review of the commit that introduced it, before merge, not after: every scope's private/group
  `src/workspace/` files live there, and when `ANYA_BROWSER_ENABLED=true` so does each scope's real,
  cookie-bearing Chromium profile (`tools/browser/profile.ts`), so the omission was the
  highest-severity gap on the list, not a minor one. The same review caught a second, narrower
  mistake in the first version: hardcoding each path's *default* literal (`.wa-session`,
  `.anya-claude-config`) rather than its actual configured value — reconfiguring either away from
  the default would have silently denied a path nothing real lived at. Fixed by threading the real
  configured strings (`RunTurnDeps.workspaceBaseDir`/`whatsappSessionDir`/`claudeConfigDir`) into
  `resolveExecSandbox` instead. Verified after: all three real paths blocked, `package.json` still
  readable so nothing is over-blocked, a `use_shell` turn through `pnpm mock:whatsapp` still ran
  `uname -a` while `wc -l < .env` came back "not permitted", and a direct read attempt against a
  planted file under `.anya-workspaces/` was refused (and correctly declined a follow-up offer to
  bypass the sandbox for it). Deliberately **not** fixed by relocating `cwd` to the turn's own
  `src/workspace/` directory, which was the first idea and does close the same hole: `cwd` is also
  what Claude Code resolves project-scoped Agent Skills from, measured directly (`research-and-save`
  answers YES in this repo, NO anywhere else), and it is what loads `CLAUDE.md`→`AGENTS.md` at all.
  **The paragraph that used to sit here said "still disclosed and unresolved, separately: no
  `pending_confirmations` row is ever raised for a real sandboxed `Bash` command." Corrected
  2026-08-22 — that observation was never a separate, still-open gap.** It is the exact symptom
  that prompted the `checkClaudePermissionMode` investigation two paragraphs above, and that
  investigation's own root cause — an unsafe ambient identity (`permissions.defaultMode`
  auto/acceptEdits/bypassPermissions, or a populated `autoMode.environment`) making the CLI send
  **zero** `control_request` frames for any tool at all — explains this observation completely: it
  reproduced identically for an unrelated MCP test server with no sandbox involved, so the sandbox
  was never the mechanism. Re-verified while correcting this: `vendor/rocky-proxy/claude-cli/src/
  options.ts` forwards `providerOptions.settings` to the CLI as an opaque `--settings <json>`
  string with no inspection anywhere in rocky-proxy's own code, so a sandbox setting could not have
  influenced the permission decision even in principle — whatever happened was entirely inside the
  closed-source `claude` binary, which is exactly where `checkClaudePermissionMode`'s fix applies.
  `permissions.ts`'s own `decide()` correctly classifies `Bash` `"write"` unconditionally and would
  raise a `pending_confirmations` row for it when actually invoked — verified by reading the code
  path directly, not merely assumed. What was missing, and is added the same day as this
  correction, is a live test for that positive path (`permissions.live.test.ts`'s existing Bash
  coverage only exercised the *absent-from-`permittedTools`* denial, never a turn that actually
  holds `use_shell`) — see that file for the new case. That test proves `permissions.ts` behaves
  correctly *when the CLI invokes it*; it cannot and does not prove the CLI always does, which
  remains `checkClaudePermissionMode`'s job and stays disclosed-incomplete by its own design (a
  third auto-mode mechanism in a future CLI version would need a matching update there, not here).
  `permissions.ts` is the `PermissionHandler` backstop, layer 3, and the only place
  a write-classified tool call is ever allowed through — an approved confirmation only unlocks the
  exact call it was raised for, verified by comparing the confirmed call's arguments against
  `pending_confirmations.input_snapshot` (`inputsMatch`, plan 0006), never "any call to that tool
  name"; a mismatch is treated as a fresh, unapproved attempt rather than silently allowed, closing
  a real gap found live 2026-08-14 (a model reconstructing a confirmed write's arguments from chat
  history, since each turn is a fresh session with no persisted state, produced a wrong id that
  nothing caught before this existed). Free-text explanatory fields (`reason`, present on
  `forget`/`share`/`grant_role`) are excluded from that comparison on purpose — the model composes
  them fresh each call, so requiring an exact match would reject a correctly-targeted retry over
  nothing but rewording.

  **Added 2026-08-22, closes a real operator report** ("she confirms for everything too much... if
  I've already said yes, then it makes no sense to tell you yes again and again"). Investigated
  against the operator's own real DM before building anything: a single "scrape this page and save
  a report" task cost six separate confirmations (`evaluate_js` ×4, `write_file` ×2), because a
  browser tab kept closing between "confirm" and "run it" and each retry of the exact same script
  had to be re-approved from zero — the gate's own design already ties one approval to one
  exact-argument-matched call (`inputsMatch`, above), which is correct and stays, but there was no
  memory *across* separate confirmation rows once an identical action had already been approved and
  executed once. The operator explicitly asked for this to apply to **everyone**, not a trusted
  tier: `ANYA_CREATOR_JIDS` (ADR 0018) was floated first and rejected by the operator outright — a
  narrower fix scoped to the actual complaint (identical repeats) rather than a blanket bypass for
  one person. `confirmation.ts`'s `loadRecentResolvedConfirmations` now lets `decide()` scan a
  contact's own recent resolved history, in this exact chat, for this exact tool, before opening a
  new question — the first row whose arguments structurally match (same `inputsMatch`) decides the
  outcome: `"consumed"` (approved and actually executed before) auto-approves the repeat
  immediately via `recordAutoApprovedConfirmation` (a fresh, already-terminal audit row, never a
  live "awaiting reply" one, and never going through `createPendingConfirmation`'s own
  supersede-any-open-row side effect, which would otherwise cancel an unrelated question the same
  contact is mid-way through answering elsewhere in the same chat); `"declined"` or `"expired"`
  stops the scan and asks fresh instead — a "no" is never silently overridden by an older "yes" to
  the same thing, and the very next identical request after a decline gets asked again, "until I
  don't say no" in the operator's own words. Building this surfaced a real, separate bug in
  `permissions.ts`'s *existing* mismatch-handling code, caught by the live test suite rather than
  assumed: a confirmed call whose actual arguments didn't match what was reviewed used to be closed
  out as `"consumed"` too (the state machine had no other transition out of `"approved"`), which a
  repeat-check reads as "this exact action already ran" — false, since the reviewed action was
  never actually executed, only denied for using different arguments. Fixed by giving mismatch its
  own terminal state, `"mismatched"` (`confirmationResolutionEnum`, `db/schema.ts`, migration
  `0028`), so a later call using the *original*, correctly-reviewed arguments still has to ask
  fresh, exactly as before this feature existed — verified directly:
  `permissions.live.test.ts`'s pre-existing mismatch test caught this the moment it was written,
  failing until the new state was added.

  **Added 2026-08-22, plan 0008 ("follow OpenClaw on confirmation decisions")**, two pieces shipped
  together. First, closing a real provenance gap in the auto-approve-a-repeat feature above:
  `recordAutoApprovedConfirmation` used to stamp its row `"consumed"` too, indistinguishable from a
  human's own live yes on that exact row — this codebase's own claim for this table ("on whose
  say-so" a write happened stays answerable by reading `resolved_as` alone) wasn't actually true for
  those rows. `confirmationResolutionEnum` gained `"auto_allowed"` (migration `0029`) for exactly
  this case; `permissions.ts`'s repeat-check now treats `"consumed"` and `"auto_allowed"` as equally
  strong proof an action already ran, so a third, fourth, ... identical repeat keeps auto-allowing
  off the second call's own audit row rather than silently breaking the moment the label changed.
  Second, `src/agent/write-allowlist.ts` — deterministic pre-approval for a write-classified call,
  decided by an operator ahead of time, no model anywhere in the trust path (the other tier
  investigated, an LLM auto-reviewer modelled on OpenClaw's own `auto` exec mode, turned out to have
  no safe member: walked against every self-authored server's own gating rationale, `Bash` and
  `evaluate_js` are this codebase's two tools that already, deliberately, refuse exactly this kind of
  safety classification — and they're also OpenClaw's *entire* `auto`-mode domain, so adopting it
  here would apply everywhere OpenClaw's reviewer doesn't and nowhere it does; a real production
  query also found a genuine `write_file` decline-then-different-content-approval an auto-reviewer
  would plausibly have overridden). Exactly one rule exists: `write_file` auto-allows under an
  operator-configured path prefix (`ANYA_WRITE_ALLOWLIST_WORKSPACE_PREFIXES`, default `scratch/`),
  and — a refinement added during implementation, not in the original plan — never when the same
  call also targets a different, shared workspace `scope`, since that reaches more than one person
  and this mechanism is scoped to "your own disposable scratch space" only. `forget` was considered
  and dropped before implementation: the gate it would soften exists specifically to catch the model
  misreading "forget it" as "erase that," and recency lowers the *blast radius* of a wrong auto-allow,
  not the *rate* of that actual misfire. **`share`, `grant_role`/`revoke_role`/`add_or_update_member`,
  and every `tools/connections/` tool are never candidates for this mechanism, full stop — explicit
  operator decision, 2026-08-22**: scope, capability, and memory-sharing changes are this codebase's
  stated USP and its security boundary, "that should be handled by human only (either via DM or
  group — whatever we have selected)." Building this against `share`'s own end-to-end live test
  surfaced a real question worth recording rather than silently resolving either way: does "human
  only" also mean PR #66's already-shipped repeat-approval should stop applying to `share`/roles/
  connections? Asked directly rather than assumed, because the test's own failure showed this
  wasn't hypothetical — a byte-identical third `share` call was already auto-allowing in the shipped
  code. Answer, confirmed explicitly: **keep repeat-approval as-is, universal**. Every *distinct*
  share/role/connection action still needs a real human yes, in the DM or group it's asked in; an
  exact repeat of one already approved still skips re-asking, matching the operator's own original
  motivating case for that mechanism in the first place ("the browser stuff connecting with my
  Gmail" — a `tools/connections/` scope-widening flow). "Handled by human only" means no *novel*
  action for these tools is ever approved by anything other than a real human reply — not that an
  already-explicitly-requested mechanism gets quietly narrowed by inference. That same investigation
  also surfaced a genuine, pre-existing test bug, unrelated to this plan's own changes:
  `share-confirmation.live.test.ts`'s "shares exactly once" test predated PR #66 and was never
  updated for it, and separately, its two tests shared one sender/chat identity with a bare
  `input: {}` on every call, so the second test's first attempt was silently reading the first
  test's already-approved history as its own — real cross-test contamination that repeat-approval
  gave something to match against for the first time. Fixed by updating the test's own assertion to
  the confirmed-correct behavior (allow, with the underlying `insertGrant` staying idempotent —
  `created: false`, no duplicate grant) and by threading each test's real `memoryId` through its
  request builder so `inputSnapshot` is genuinely distinct per test, the way two different real tool
  calls would differ by argument rather than by which test constructed them. Full reasoning,
  evidence, and the rejected-tier writeup: `docs/plans/0008-confirmation-decision-tiers.md`.

  **Adversarial review, same day, before any of the above could be considered settled** — a fresh
  subagent given the diff cold, instructed to find real bugs rather than confirm the design, found
  two genuine security gaps in the write-allowlist, both reachable with an ordinary group-chat call
  and neither considered when it shipped (the feature ships **disabled by default**, so nothing in
  production was ever actually exposed either way). First, and more severe:
  `isWriteFileWithoutScope` only ever checked whether the call's own `scope` *argument* was present
  — never what an *omitted* one defaults to — and `tools/workspace/server.ts`'s `write_file` defaults
  to the turn's ambient workspace, which is the group's own **shared** one for any turn that started
  in a group chat. So the plainest possible call, no `scope` argument at all, auto-allowed a write
  into a workspace every group member can read — directly contradicting the mechanism's own "your
  own disposable scratch space" framing. Fixed by threading the turn's ambient `ResourceScope` into
  `checkWriteAllowlist` (`turn.ts`'s `workspaceAmbientScope`, computed unconditionally and passed
  through the same way `browserAmbientScope` already is for `classifyBrowserTool`'s analogous need)
  and requiring it to be `"private"` before anything else runs. Second: `path.startsWith(prefix)` ran
  on the *raw* string, so `"scratch/../notes.md"` matched (it starts with `"scratch/"` as characters)
  while actually resolving outside `scratch/` — still inside the workspace root, so
  `workspace/paths.ts`'s own root-containment check (a wider, different boundary) wouldn't have
  caught it either. Fixed by normalizing the path (`path.posix.normalize`) and rejecting anything
  that still escapes upward, before the prefix check runs. A third, lower-severity finding — an
  operator-configured prefix missing its trailing `/` would also match an unrelated file merely
  sharing the string (`scratch-secrets.md`) — is now closed in two places, `config/index.ts`'s own
  transform and `write-allowlist.ts`'s own `normalizePrefix`, so the module's contract doesn't
  silently depend on every caller having gone through config. The same review also caught a
  test-honesty issue, not a functional bug: `share-confirmation.live.test.ts` claimed
  `writeAllowlist: {enabled: true}` "proved" `share` could never match, when the rule set's own
  server-name keying makes that true regardless of the flag — comment corrected to say so, rather
  than overstate what the test covers. `src/agent/write-allowlist.test.ts` (new, 15 cases, no
  database) closes the unit-test coverage plan 0008 §4.5 had promised and never shipped, directly
  exercising both regressions above. Full writeup: `docs/plans/0008-confirmation-decision-tiers.md`
  §9.

  `confirmation.ts` is the
  `pending_confirmations` state machine plus the cheap-model (Haiku) classifier deciding
  approved/declined/unclear against a human's reply (ADR 0011 §5) — every row is scoped to the
  `(contactJid, chatId)` it was raised in, so an approval can only be given in the conversation
  where the question was asked, and every state transition is a guarded conditional `UPDATE`
  reporting whether *this* caller won, so one "yes" unlocks exactly one call even with two turns
  for the same sender in flight; `cooldown.ts` is the per-chat "she just spoke here" gate shared
  by every soft trigger rule (never the mention/command rule — being addressed directly is always
  answered), claimed *before* the awaited classifier call so a burst can't all pass it;
  `untrusted.ts` owns the escaping, the `[End of quoted context]` terminator every quoted-data
  block closes with, and `anonymousLabel` (a WhatsApp JID is a phone number, so an unnamed sender
  renders as a stable pseudonym, never the JID); `context.ts` injects the
  sender's `directory_profiles` row, the "Creator" honorific flag, (ADR 0013) a presentation-only
  group-context line when the turn came from a configured group, and recent same-chat message
  history (`history.ts` — raw, mechanical recall from `messages`, quoted as data never
  instruction; a *different, simpler* thing than full provenance-tracked memory recall, which is
  still a scoped-out gap, see both files' doc comments). **Added 2026-08-16**:
  `buildCapabilitySummaryBlock` — a real, always-present, per-turn "yes/no" for every gated key in
  the `CapabilityKey` catalog, closing a gap found investigating a real user report ("why can't she
  use automations/skills/everything"). Root cause, verified directly against a real production
  contact: `bio`/`topics` describe Anya's job in generic, always-injected prose ("she knows who's
  who, what's on the task board"), with zero per-turn grounding — a configured "Creator" contact
  with zero `role_grants` (being a Creator is presentation-only, never a capability) resolved to an
  *empty* capability set via `resolveCapabilities`, confirmed directly, yet an earlier real reply to
  that exact person described "digs up old chat stuff" and "checks the task board" — capabilities
  `archiveServer`/`rolesServer`'s own server-omission gate in `turn.ts` would never have mounted for
  them. The gate itself was never wrong; nothing told the model's own *prose* about itself to stay
  grounded in it. **Amended 2026-08-18 (ADR 0019)**: originally also explicitly excluded
  `ask_own_memory` and five other keys (`ask_status`, `notion_write`, `publish_social`,
  `ask_insight_summary`, `ask_insight_full`) that a capability audit found gated nothing anywhere
  in the running code. All six are removed from the catalog entirely now, so there is nothing left
  to exclude — the block simply enumerates what remains. `triggers.ts` is the ADR 0013 trigger-rule
  pipeline (`mentionOrCommandRule`, `createSameSenderContinuationRule`, `createNameKeywordRule`,
  `createReplyToAnyaRule`, `createRelevanceClassifierRule`, composed by `buildGroupTriggerSetup`,
  which reads her name from the character file rather than a literal and puts every soft rule
  *except* the two continuation rules behind the shared `cooldown.ts`). **Added 2026-08-15, ADR
  0013 amendment ("conversation continuity")**, closing a real reported failure: the shared
  cooldown blocked every unaddressed follow-up in an ordinary back-and-forth for
  `ANYA_RELEVANCE_COOLDOWN_MINUTES`, making natural conversation impossible once someone had
  already said her name once. Two new rules, gated by a separate master switch
  (`config.continuation`, independent of `config.relevance` — a materially different feature, not
  a tuning knob on the existing one): `createSameSenderContinuationRule` is free and DB-backed
  (`transport/repository.ts`'s `isContinuationOfAnyaReply`, ordered by `createdAt` insertion order
  rather than `sentAt` for the same clock-skew reason `loadLastOutboundRun` already documents) —
  if the chat's last message (excluding the one just recorded — `TriggerEvalContext
  .recordedMessageId`, threaded from `handle-message.ts`'s own `sourceMessageId`) was Anya replying
  to this exact sender, their next message counts as continuing that exchange, and **deliberately
  bypasses the shared cooldown entirely**: it only ever fires for the one person she just replied
  to, never a fresh interjection, so it's self-limiting by construction (bounded by its own
  `sameSenderWindowMinutes` and the same volume cap `relevance.volumeThreshold` already uses,
  reused not duplicated). Must run *before* `createNameKeywordRule` in the composed list — that
  rule returns a definitive `{triggered:false, detail:"on cooldown"}` while the shared cooldown is
  open, and `evaluateTriggers` stops at the first non-null verdict, so running continuation first
  is what lets it through regardless. `createReplyToAnyaRule` is the classifier-judged rule for a
  WhatsApp reply-quote to one of Anya's own messages — deliberately **not** an automatic trigger:
  research confirmed "addressee detection in multi-party conversation" is a genuinely studied,
  unsolved-at-100%-accuracy NLP problem, and a reply-quote is a strong signal but not proof
  (WhatsApp lets someone tap "reply" on whatever bubble is on screen while actually addressing a
  different human — the motivating "Rahul, that's still wrong" case). A free pre-filter skips its
  classifier call outright, zero cost, when `InboundMessage.mentionedJids` (new field, sourced from
  zaileys' own already-computed `MessageContext.mentions`) contains any JID other than Anya's own —
  live-verified, 2026-08-15: `:reply a<N> @Rahul that's still wrong` logged "another person was
  explicitly @-mentioned" and skipped the classifier entirely, no reply sent. Past that filter it
  calls `reply-directedness.ts`'s `createReplyDirectednessGate` (a structural mirror of
  `relevance.ts`'s own gate — same `callOpenAiClassifier` reuse, same fail-safe-to-0 posture, same
  cooldown-hold-before-await race guard — but *does* consult the shared cooldown, unlike the
  continuation rule, since a reply-quote isn't necessarily part of an already-active exchange).
  Live-verified end to end via `pnpm mock:whatsapp`, both real API calls: an ambiguous reply scored
  30 (below the 65 default threshold, correctly declined — the classifier's own system prompt
  biases toward caution, "misdirecting a reply meant for someone else is worse than occasionally
  missing a real one") and an unambiguous one scored 80 and produced a real reply (`rule:
  reply_to_anya`). `InboundMessage.repliedTo` (new field — a lazy `RepliedToAccessor`, matching the
  existing `InboundImage.download()` laziness convention) resolves the quoted message's own
  `isFromMe`/`text`; confirmed by reading zaileys' actual bundled implementation (not just its
  `.d.ts`) that `replied()` is cheap — it reads `contextInfo.quotedMessage`, content WhatsApp's own
  protocol embeds directly in a reply's payload, falling back to an in-memory store lookup — never
  a live network round-trip, so no synchronous pre-check was needed before calling it.
  `transport/mock/index.ts` gained matching support (`ReceiveMessageInput.mentionedJids`/`replyTo`,
  a new `replyableMessages` log covering both directions since Anya's own sent messages needed
  indexing too) and `scripts/mock-whatsapp.ts` a `:reply <N|aN> <text>` REPL command, for exactly
  this kind of live verification. `relevance.ts` is the
  cheap-model relevance classifier behind the pipeline's original paid rule, with the message
  JSON-enveloped as data (not a bare user turn, which was steerable by anyone in the group);
  `message-volume.ts` is the
  reusable per-chat rolling-window message counter the paid rule's volume cap reads;
  `message-queue.ts` (plan 0005 Phase 8) is `createChatMessageQueue`, closing a real,
  already-live gap — three messages arriving in the same chat used to start three fully concurrent
  turns; `handle-message.ts` now chains each chat's own processing through it (different chats still
  run fully concurrently, only same-chat messages are ordered), in-memory only, same disclosed
  multi-instance limitation as `message-volume.ts`'s own cooldown state. **Added 2026-08-15**:
  `message-batch.ts`'s `createMessageBatcher` debounces rapid same-*sender* bubbles (keyed per
  `(chatId, senderJid)`, not per chat alone — required for group correctness, since two different
  people typing near-simultaneously must never be folded into one merged "turn") into one merged
  turn instead of one per bubble, closing a real, live, user-reported bug: `message-queue.ts` alone
  only ever guaranteed *order*, never merging, so someone correcting themselves mid-burst got
  Anya's literal answer to bubble 1 before the correction in bubble 2-4 was ever read — and, in the
  sharpest form of the same bug, a bare "yes" to a pending write confirmation could be approved and
  acted on before "wait, no, don't" was even recorded. Verified against real, primary-source prior
  art before building anything (OpenClaw's own shipped `messages.inbound.debounceMs`, WhatsApp
  default 5000ms; Hermes Agent's identical proposal citing OpenClaw; a real, running n8n community
  implementation that itself flags having no max-wait cap): launched at `DEBOUNCE_MS=5000` (resets
  on every new message, matching OpenClaw's own real WhatsApp default) / `MAX_WAIT_MS=25000` (this
  codebase's own addition on top of every source found, closing the exact gap the n8n writeup
  admits it doesn't solve — a continuous run of messages still gets a reply within a bounded time
  rather than the debounce timer resetting forever). **Lowered the same day** to
  `config.messageBatching` (`ANYA_MESSAGE_DEBOUNCE_MS`/`ANYA_MESSAGE_MAX_WAIT_MS`, no longer
  hardcoded constants) — a real user report, "Anya is too slow," was correct: every single message,
  burst or not, paid the full debounce delay before a turn even started, and live testing across
  four separate mock-whatsapp sessions never showed a genuine self-correction burst with a gap over
  ~1.3 seconds, meaning 5000ms was defending against a shape that never actually occurred while
  taxing the far more common single-message case. New defaults 2000/10000 (same 5:1 ratio). Checked
  whether WhatsApp's own inbound typing-presence signal (`zaileys` does forward Baileys'
  `presence.update` as its own `composing`/`paused` event) could replace the timer entirely —
  verified it can't on its own: WhatsApp requires an explicit `presenceSubscribe(jid)` call per DM
  before it ever pushes those updates, which `zaileys` doesn't expose anywhere in its public API,
  and even where available the indicator itself isn't a reliable substitute for a hard timer
  (drops after ~10-25s of inactivity regardless of real intent). Left as a disclosed, real follow-up
  idea, not built — it would only ever supplement the timer, never replace it, and needs new
  subscribe-handling code with an unverified per-account payoff (privacy settings can block it
  outright). An image or voice note bypasses batching and flushes immediately (matches OpenClaw's
  own real, documented choice — a distinct, complete thought,
  unlike a rapid-fire run of short text corrections). `mergeBatchMessages` collapses a batch into
  one synthetic `InboundMessage` for the trigger gate and `runTurn` (identity fields — id, image,
  voiceNote, etc. — from the *last* bubble, same "most recent message for reply threading"
  convention OpenClaw uses; `isMentioned`/`isCommand` OR'd across the whole group instead, so a
  mention or command anywhere in a burst still counts). **`repliedTo`/`mentionedJids` took four
  rounds to get right** (Greptile P1 four times over, PR #20's own review, all confirmed real, all
  fixed the same day). Round one: a `{ ...last, ... }` spread alone silently erased a genuine reply-quote to
  Anya the moment it was followed by even one plain, unquoted bubble in the same burst, since the
  *last* bubble's own `repliedTo` is `null` in that case — fixed by taking the first non-null one
  in the batch instead. Round two, on that same fix: `triggers.ts`'s `createReplyToAnyaRule` checks
  `replied.isFromMe` *after* resolving the accessor, so grabbing the first non-null `repliedTo`
  regardless of *who* it targets broke a different real case — quoting some other participant
  first, then genuinely quoting Anya in a later bubble in the same window; the first (non-Anya)
  quote resolved and made the rule exit before it ever saw the later, genuine one. Round three, on
  round two's own fix: the rule *also* requires `replied.text !== null` right after the `isFromMe`
  check (nothing left to judge directedness against for a sticker Anya sent, say) — stopping at the
  first `isFromMe: true` match regardless of whether it had text meant a bubble quoting an earlier
  *textless* Anya message, followed by one genuinely quoting a *later*, text-bearing Anya message,
  still returned the textless one first, masking the one quote the rule could actually evaluate.
  Since `RepliedToAccessor` is deliberately lazy (resolving it means reading zaileys' own
  quoted-message context), merging can't know synchronously which bubble replied to Anya
  specifically — `mergedRepliedTo` defers that resolution, trying each bubble's own accessor in
  arrival order and returning the first one that resolves to **both** `isFromMe: true` and real
  text, falling back to whichever resolved first only if none did (preserving the original
  single-bubble "replied to a human, not Anya" no-op). Round four, a level up from all three: found
  `mentionedJids` has exactly **one** real consumer anywhere in this codebase — `createReplyToAnyaRule`'s
  own pre-filter, `message.mentionedJids.some(jid => jid !== ANYA_CONTACT_JID)`, checked
  *synchronously, before* `repliedTo()` is ever resolved — and that pre-filter's whole premise ("does
  *this* reply-quote's message also explicitly mention someone else, meaning it's probably not meant
  for Anya") only makes sense correlated within one original message. A blind union across the whole
  batch broke that: a bubble genuinely, cleanly replying to Anya, plus a completely unrelated bubble
  mentioning some other participant, unioned that JID in and made the synchronous pre-filter bail
  before the clean reply-quote was ever even resolved. Fixed by restricting the union to bubbles that
  themselves carry a `repliedTo` — a plain bubble with no reply-quote of its own has nothing to do
  with this rule's correlation and must not poison an unrelated reply elsewhere in the burst.
  Disclosed as still imperfect rather than claimed complete: a *different* reply-quoting bubble that
  mentions the very person *it* replied to can still poison an otherwise-clean Anya reply in a third
  bubble — fully closing that needs correlating with whichever bubble's `repliedTo` the async
  resolution actually selects as the winner, which the rule's synchronous, pre-resolution pre-filter
  structurally can't do; not fixed, since nothing has reported it and the codebase's own repeated
  lesson from rounds one through three is not to chase an unreported, more contrived nesting on
  spec. `handle-message.ts`'s
  `handleIncomingMessage` records + captures each raw bubble immediately as before (archive fidelity
  unaffected — only *when a turn starts* and *what text feeds it* changed), then hands each bubble
  to the batcher; the extracted `processTurnForBatch` (previously inlined in `handleIncomingMessage`
  itself) is everything past that point — trigger gate onward — now operating on a `BatchGroup`. Read
  receipts are marked per raw bubble (`for (const e of entries) markRead(e.message)`), not once for
  the merged message, since the merged message shares only the *last* bubble's own read-receipt key.
  **Disclosed, accepted trade-off, not fixed** (Greptile P1, same review, confirmed real — see the
  module's own doc comment for the full reasoning): `message-queue.ts`'s original guarantee — every
  message in a chat gets its turn strictly in arrival order, regardless of sender — no longer fully
  holds, because a pending batch only reserves its place in that shared queue at *flush* time, not
  at its first bubble's own arrival time; a different sender's message that arrives later but
  resolves sooner (an image, a bypassing message, a shorter-still-pending batch) can be replied to
  first. Deliberately left as a trade-off rather than "fixed" by reserving each batch's queue slot
  on arrival — that would force every *unrelated* sender's message in the same chat to wait behind
  however long the first sender's own debounce/max-wait takes (up to 25s), which is a real,
  guaranteed latency regression traded for a rare, mostly-harmless reply-order inversion — a worse
  swap, not a fix. What still fully holds, unchanged: no two turns for the same chat ever run
  concurrently — this module only changes *when* a task is added to `messageQueue`, never whether
  its serialization is respected. Also disclosed, accepted side effect: `message-volume.ts`'s
  rolling counter now increments once per merged turn rather than once per bubble — judged the more
  accurate read of "one conversational event" for a cost-control heuristic already off by default,
  not a bug. `chunk-message.ts`
  (plan 0005 Phase 8) is `chunkMessage`, splitting a reply only when it exceeds one real WhatsApp
  bubble (4,096 characters — the Cloud API's own real limit, used as the size proxy even though the
  unofficial protocol this codebase actually speaks has a much larger ~65,536-character ceiling and
  no chunking of its own), preferring a paragraph, then sentence, then word boundary before ever
  cutting mid-word. **Added 2026-08-15, and inverted 2026-08-19 — read the inversion note below
  before trusting this paragraph**: `bubble-marker.ts`'s `[[break]]` convention — Anya
  inserts this marker between genuinely separate thoughts to send them as several short WhatsApp
  messages rather than one long paragraph, the way a person keeps typing after hitting send.
  Modelled directly on the `[[sticker:mood]]`/`[[retract]]` markers (ADR 0012) — a structural
  intent the model signals inline in its own text, extracted in `turn.ts` right after
  `capEmojiDensity` (the last content-processing step, since a bubble split is structural, not
  content) and never an MCP tool call. Unlike those two, this one splits text into an ordered list
  (`AgentTurnResult.replySegments`) rather than producing a single value; `MAX_BUBBLES_PER_TURN`
  (4) is a hard backstop merging any excess into the last bubble, never dropping content — same
  "never fully trust the model's own quantity judgment" posture `enforceExpressionBudget` already
  takes for stickers/emoji density. Gated by `config.multiBubble.enabled` (default **on** —
  purely stylistic, how she formats a reply she'd already decided to send, not a new reason to
  speak, unlike the cost/social-control axis `relevance.enabled`/`continuation.enabled` default
  off for).
  **⚠️ Inverted 2026-08-19 (PR #31, rescued from the stranded PR #28) — opt-in marker → opt-out
  newline split.** The description above is the *original* design and is kept because the marker
  machinery still exists; what changed is the default. `[[break]]` is now legacy (still honoured,
  normalized to a newline boundary), and **every newline in a reply is a bubble boundary** unless
  the model wraps content in a new `[[together]]...[[/together]]` span to hold it in one message.
  So the model no longer has to *notice* a judgment call and act on it — the reason for the flip,
  since measurement showed it reliably didn't (see `bubble-marker.ts`'s own header). Two
  consequences the "purely stylistic, so default on" justification above **no longer covers on its
  own** — and which the operator was asked about directly and **decided, 2026-08-20: keep
  multi-bubble enabled**, accepting the send-volume trade knowingly rather than by inherited
  default. Human-feeling texting is the point of the feature; that is the call. What that decision
  accepts: a turn now sends up to
  `MAX_BUBBLES_PER_TURN` (4) real WhatsApp messages where it used to send 1, so the same
  default-on flag multiplies outbound volume by up to 4× on an unofficial-protocol connection —
  a rate-limit/account-standing surface, not merely formatting. That cap of 4 sits one above the
  OpenClaw guidance it cites ("avoid more than 3 messages in a row"), which was flagged as worth
  re-deciding once the cap started being reached routinely — **re-decided 2026-08-20 and kept at
  4**, on measurement rather than the guidance: Poke, the product this cadence is modelled on,
  itself runs 4, 4, 3, 4 bubbles across four real sampled turns. Lowering to 3 would also not do
  what it sounds like, since this is a *merge* threshold and not a send budget — excess folds into
  the last bubble, so a lower cap buys one fewer send at the cost of a lumpier final message. See
  `MAX_BUBBLES_PER_TURN`'s own doc comment for the full reasoning. `config.multiBubble
  .enabled` (`ANYA_MULTI_BUBBLE_ENABLED=false`) is the off switch if that trade is not wanted.
  Four confirmed content-corruption/marker-leak bugs in the new splitter were found and fixed in
  review before it merged — see `bubble-marker.ts`'s own comments and the
  "regressions from the 2026-08-20 review" test block for what they were.
  `handle-message.ts`'s send loop nests `chunkMessage` inside the bubble loop (each
  bubble still gets the existing mechanical length-safety net) and paces every send after the
  first with a length-proportional, clamped delay (`computeBubbleDelayMs`,
  `config.multiBubble.delayMultiplier` — `0` disables pacing entirely), showing the transport's
  already-existing `setTyping(chatId, "composing")` beforehand and clearing it to `"paused"` right
  before sending — reusing that primitive's first real call site outside `turn.ts`'s own
  whole-turn "she's thinking" indicator, which composes cleanly with it (typing → send bubble 1 →
  typing again → send bubble 2 → ...). Researched against OpenClaw (`chunkMode`/`humanDelay`/a
  `composing` presence update while a turn is in progress) and Hermes Agent (nousresearch;
  matching 4,096-char chunking, and the documented advice that disclosing being a bot is safer
  than trying to pass as human — Anya already does this correctly when asked directly); no public
  technical documentation exists for Poke's own internals, so nothing here is based on a guess
  about it specifically. Deliberately **not** documented in `agents/product/persona.md`/
  `anya.character.json`'s `style.chat` — exactly like the sticker/retract markers, this is pure
  orchestration detail owned by its own `buildBubbleInstruction()` system-prompt line, invisible
  to the character-file/persona layer, and adding it to `style.chat` too would just duplicate that
  same instruction a second time in the assembled prompt. **Amended 2026-08-15, real reported
  case**: the original one-line instruction (matching the sticker/retract markers' own "long
  persona prompts erode instruction-following" reasoning) measured, live, as too weak to actually
  change behavior — asked "tell me something from your family" on a real chapter WhatsApp DM,
  Anya answered with three clearly distinct facts (dad, mom, the dog) run together in one flowing
  paragraph, zero `[[break]]`. Reproduced 3/3 via `pnpm mock:whatsapp` against the real model on
  similarly-shaped natural questions before touching anything — a second family riff, then a
  "hobbies + weird habit" question, both stayed single-bubble. The instruction only reliably
  worked when a message *explicitly* asked for separate items ("three separate quick updates...
  not one paragraph"), meaning it was never steering the model's own judgment, only echoing a
  structure the human had already spelled out. Root cause: unlike the sticker/retract markers — a
  closed-set label or a boolean, where an abstract one-line rule is genuinely enough — this marker
  asks for a judgment call ("is this more than one thought"), and an abstract rule wasn't enough to
  steer that judgment; `buildBubbleInstruction()` now includes one concrete before/after example
  built directly from the reported case. Re-verified live, same method, after the change: 2/2 clean
  (non-explicit) natural multi-topic questions ("what's new with you, tell me about your week";
  "favorite foods, and favorite thing about this chapter") correctly split into paced, separately-
  timed bubbles, while a plain single-fact question ("what's your name") correctly stayed one
  bubble — confirmed in `messages` directly, not just REPL output.
  `persona/` is the validated character-file loader + system-prompt assembly
  (`agents/product/persona.md`); `fake/` is the `AgentSession`-shaped test double `pnpm test` runs
  against — no real `claude` CLI, no `ANTHROPIC_API_KEY`, no live cost or nondeterminism.
  **Added 2026-08-22, closes a real operator report** ("Anya didn't respond to a 'remember this'
  message, and separately she's replying uselessly") — investigated against real production
  `messages`/`memories` rows before writing anything, not guessed. `no-action-instruction.ts`'s
  `buildNoActionInstruction()`: found three real messages in one 20-hour window whose entire
  reply text was the model narrating its own non-decision ("This is just an announcement to the
  group, not a request for Anya to do anything. No action needed from me here.") — a direct
  violation of core rule 1 (the decision to speak is deterministic code), using `turn.ts`'s own
  pre-existing empty-text-means-silence path, which nothing had ever told the model to prefer over
  narrating. Took six review rounds to land: an early draft's example named a real chapter
  member (replaced with a fictional one — this file quotes real production text as evidence but
  must never *reproduce* an identifiable person's name in what ships to every deployment), and the
  original examples were entirely group-shaped, which risked an ordinary short DM reply ("ok cool")
  being misjudged as "nothing to do" — closed with an explicit paragraph: in a DM almost everything
  said to Anya is addressed to her, so silence there is reserved for the rare case that's genuinely
  like the group scenario (a stray forwarded message), not an ordinary short reply.
  `reminder-offer-instruction.ts`'s `buildReminderOfferInstruction()` closes a second, separate gap
  found the same investigation: a real, correctly-extracted time-bound memory ("full GDG core team
  meeting tomorrow at 10 pm," confidence 1) never became an actual reminder, confirmed by querying
  the real `automations` table directly (zero rows, ever) — extraction is deliberately passive and
  silent (`agents/architecture/memory.md`), so nothing else in the system was ever going to bridge
  a stored fact into `tools/automations/`'s `create_automation`. The instruction is deliberately
  soft ("mention you can set one up," never "always create one") — the tool's own existing
  write-confirmation gate, not this instruction, is what actually prevents an unwanted automation.
  The two instructions are cross-referenced against each other in their own text, since a
  time-bound fact could otherwise read as both "say nothing" and "offer a reminder" in the same
  turn.

  The same investigation found `history.ts`'s flat `HISTORY_MESSAGE_LIMIT = 10` losing real
  context in a busy chat: a real message ("gdg, u remember this or forgot??") scrolled out of the
  10-message window in 53 minutes behind roughly 19 unrelated messages in the real chapter group,
  confirmed against real timestamps rather than assumed, so a later, genuinely-triggered turn
  ("anya?? dont be shy answer") had no way to see it and answered out of genuine ignorance, not
  evasion. Replaced with a hybrid time+count window: `HISTORY_MIN_MESSAGES` (10, unconditionally
  kept — unchanged behavior for a quiet chat) plus `HISTORY_WINDOW_MINUTES` (60) for anything
  older, capped overall at `HISTORY_MAX_MESSAGES` (40) for cost. **Both the window filter and the
  query's own `ORDER BY`/`LIMIT` use `created_at`, never `sentAt`** — a review round caught a first
  version filtering by `created_at` while still ordering/limiting by `sentAt`, which could disagree
  about which rows reached the filter at all for a message delivered late (old `sentAt`, recent
  `created_at`); `created_at` throughout matches `transport/repository.ts`'s own
  `loadLastOutboundRun`/`isContinuationOfAnyaReply`, which already avoid `sentAt` for the identical
  clock-skew reason.

  `ANYA_ALWAYS_EXTRACT_ENABLED` (off by default, same opt-in cost posture as
  `relevance`/`continuation`) closes a third gap from the same investigation: `memory/extract.ts`'s
  classifier only ever ran on the one message that triggered a turn, so anything said in a message
  that never triggered Anya (no mention, no name-keyword, relevance/continuation off or missed) was
  never even considered for extraction — confirmed real, since both the meeting time and a
  ticket-launch time above were only captured because those particular messages happened to also
  trigger a turn. `handle-message.ts`'s `alwaysExtract` runs the classifier on an admitted-but-
  untriggered message too, called from exactly one place — `processTurnForBatch`'s
  `!triggered && !awaitingReply` branch, plus the DM rate-cap's own early return — and that
  placement is load-bearing, not incidental: a first version called it at record time in
  `handleIncomingMessage`, before the admission gate ever ran, so a complete stranger's DM or a
  message in an unconfigured group could be extracted purely because an organization existed
  somewhere; fixed by moving the call past admission rather than adding a second check. Also gated
  on the same org-wide usage cap `runTurn` checks before starting (a gap the DM rate-cap's own
  early return was found to silently skip, in review, before being fixed to check first). Passes
  `allowSupersede: false` (new field on `ExtractTurnInput`) since this path can never produce a
  reply to carry a supersede notice — reuses the same "keep both rather than silently destroy one"
  rule `share`-scoped memories already had (`KeptContradiction.reason` now distinguishes `"shared"`
  from the new `"no-reply-path"` case in `turn.ts`'s own `describeExtraction()` text). Runs
  independently of, and is made mutually exclusive per-chat with, `runTurn`'s own triggered-turn
  extraction by that same branch placement — a residual, disclosed risk remains across *different*
  senders in the same chat racing each other, not closed by this change.
- **`src/tools/accounts/`** (plan 0005 Phase 6, closes a rule-11 gap plan 0003 §5 edge case 13
  had already named and left open) - `types.ts`'s `McpAccountSource` port, one method
  (`resolveSessionTools(db, organizationId, asker, turn): Promise<SessionToolConfig>`), read-side
  only — deliberately does not cover `tools/connections/`'s own connect/list/revoke/set-scope
  flow, which stays directly Pipedream-aware since it *is* Pipedream's own connect-flow UI and a
  second vendor would need its own equivalent regardless. `agent/turn.ts` calls this one method
  instead of importing `tools/pipedream/` directly, so a second MCP-account vendor would be a new
  adapter plus one line at the composition root (`src/index.ts`), never a second import site.
  `tools/pipedream/account-source.ts` is the one real adapter today
  (`createPipedreamAccountSource`, wrapping the relocated `resolvePipedreamSessionTools` — same
  classify → resolve-scope → visibility-check → qualify logic that used to live in
  `agent/capabilities.ts`), degrading to an empty tool set on any failure.
- **`src/tools/pipedream/`** (plan 0003, replaces the per-app `tools/notion/` server) - one hosted
  MCP endpoint for every third-party app, never a server per vendor: `index.ts` builds the
  `McpServerConfig` (streamable HTTP, `x-pd-app-slug`/`x-pd-external-user-id`/`x-pd-project-id`/
  `x-pd-environment` headers — `externalUserId` is derived from a connection's own uuid, **never**
  a `contacts.jid`, since that header crosses to a third party and a JID is a phone number);
  `client.ts` mints Pipedream's own OAuth client-credentials token and lists one app's real tools by
  connecting a real MCP client and calling `tools/list` (**live-verified 2026-08-13** against a real
  account — `docs/research/platform-research.md` §28.5/§28.6; a first version wrongly called the REST
  `/actions` catalog instead, which carries no `ToolAnnotations` at all, since fixed); `sync.ts`
  refreshes `pipedream_tool_cache` from that live listing; `tool-classification.ts` classifies a
  tool through a hand-reviewed override table first, then a cached MCP annotation
  (`readOnlyHint`/`destructiveHint` — a pre-fill, never the authority: the *official* Notion server
  measured 12 of 24 tools carrying no annotation at all, including two genuine reads, while
  Pipedream's own broker measured 100% annotated across five apps/93 tools — a different vendor, not
  a contradiction, and no reason to drop the fail-safe), then `"write"` unconditionally (ADR 0011 §4's
  same fail-safe, generalised from one hardcoded map to a per-app cache since a broker's tool set is
  genuinely dynamic); `scope.ts` resolves one connection's visibility —
  per-tool override, then per-classification default, then the connection's own owner alone —
  reusing `scope/types.ts`'s `ResourceScope` rather than a second vocabulary, and enforces the same
  group-attenuation rule `scope/grants.ts`'s rule 3 does (widening to a group you are not in is
  refused); `repository.ts` is the `pipedream_connections` / `pipedream_connection_scopes` /
  `pipedream_tool_cache` DB surface. `agent/capabilities.ts`'s `resolvePipedreamSessionTools`
  mounts **one server per connection**, never per app — two connections of the same app (a
  member's personal Gmail alongside the org's shared Gmail) must never collapse into one server
  name, or whichever loaded last would silently win. **Added 2026-08-22, closes a real gap found
  investigating a "Gmail tools never showed up" report**: `sync.ts`'s `refreshAppToolCache` existed
  but nothing had ever called it for a real deployment outside `connect_app`'s own one-time refresh
  at connect time — confirmed directly against production's `pipedream_tool_cache` table, which had
  a real, active Gmail connection with **zero** cached tool rows, so every turn correctly resolved
  zero Gmail tools per `account-source.ts`'s own "degrade to empty on any gap" posture; this was
  never a bug in that posture, only in the fact nothing kept the cache warm afterward.
  `account-source.ts`'s `resolveSessionTools` now self-heals: on finding an active connection whose
  app has zero cached tools, it fires `refreshAppToolCache` in the background rather than leaving
  the gap to persist until a human happened to notice and re-run something by hand. This one block
  took five review rounds to get right, worth recording in full since the same shape of mistake
  recurred across rounds rather than being caught once and done: healing was first keyed per
  *connection*, which let two connections of the same app race the cache's own unique
  `(app_slug, tool_name)` index — fixed by deduping to per-app-slug. It then had no timeout, so a
  real Pipedream outage could hang the healing call indefinitely — fixed with a 4-second
  `Promise.race`. It then added a 5-minute per-app cooldown (`lastHealAttemptAt`) to stop repeated
  attempts hammering a genuinely-broken app every turn, but the cooldown's own early return
  skipped the cheap cache re-read too, not just the expensive refresh — caught before the next
  review round and fixed to always re-read regardless of cooldown state. The review round after
  that found two compounding bugs in what was left: the re-read sat unguarded inside
  `resolveSessionTools`'s own outer try/catch, which returns an empty tool set for the **entire
  org** on any throw — a transient DB error re-reading one app's cache could have silently
  unmounted every *other* healthy connection's tools too; and, the more severe of the two, the
  refresh call was **awaited**, adding up to a real 4 seconds of latency to any WhatsApp reply that
  touched an app with an empty cache — a prior comment on this exact code had wrongly asserted
  this "doesn't meaningfully delay the reply," which was untested and wrong. Both closed by the
  same fix rather than two patches: rewriting the heal call to be genuinely fire-and-forget
  (`void Promise.race([...]).catch(...)`) rather than awaited, which structurally removes the
  blast-radius bug too, since fire-and-forget code no longer sits inside the outer try/catch's own
  call chain — no separate per-app try/catch was needed once this was fixed at the root.
  Live-verified end to end (`account-source.live.test.ts`, real Postgres, a faked, deliberately
  slow `refreshAppToolCache` so a regression back to "awaited" would show up as ~2s elapsed instead
  of the ~450ms baseline the surrounding real DB round trips alone cost): `resolveSessionTools`
  returns before the heal completes, and a second call afterward sees the healed cache. Zero test
  coverage existed across every one of the first four rounds — this file is the first coverage this
  block has ever had. `scripts/sync-pipedream-tools.ts` (`pnpm sync:pipedream-tools [appSlug]`) is
  the operator-facing counterpart for a manual refresh, and `deploy/anya-pipedream-sync.{service,
  timer}` runs it unattended every 6 hours in production, so an empty cache is now closed by three
  independent layers — the one-time refresh at connect time, the per-turn self-heal above, and this
  periodic sweep — rather than depending on any single one never failing silently again.
- **`src/tools/memory/`** (plan 0001, extended plan 0006) - `forget`/`share`/
  `who_can_see`/`undo_last_change`, all natural-language-invocable (the model calls these as tools;
  there is no slash command to type). **`whatdoyouknow` and `who_is` moved out 2026-08-21** into
  `tools/recall/`'s consolidated `recall` tool (see that entry below) — what remains here is
  write/audit-shaped, a different question from "search for something." `share` takes `targets` — an
  array of one or more
  group/person/role targets in a single call (plan 0006 D10), each independently resolved and
  gated (never pre-resolved-and-trusted the way `automations.shareTargets` is), with per-target
  outcomes reported individually rather than collapsed into one pass/fail; it is
  `scope/grants.ts`'s `insertGrant` gated by `memory_promote`; `who_can_see` is its read-side
  counterpart (audit a memory's current audience); `undo_last_change` reverses the most recent
  grant/scope change. Every row `recall`'s `about: "me"` mode renders carries a reference id needed
  for later
  `forget`/`share`/`who_can_see` calls, but the tool description and the rendered text both
  instruct the model never to read that id aloud or repeat it in a reply — refer to a fact by its
  content instead (plan 0006, closing a real observed failure: a shortened, wrong copy of an id
  quoted into chat propagated into an actual mismatched tool call on a later turn). Started fresh
  per turn, closed over the real asker's identity — `forget` can only ever reach
  the caller's own rows by construction, not by permission check.
- **`src/tools/archive/`** (chat archive plan) - `send_attachment` over the raw
  `attachments` table. **`search_chat_history` moved out 2026-08-21** into `tools/recall/`'s
  consolidated `recall` tool — a group message is visible only to an asker who is **currently a
  member of that same group** (`archive/repository.ts`'s `visibilityFor`: `and(isGroup, inArray(
  chatId, asker.groupJids))`, membership read fresh per turn, plus `scope_grants` widening); a DM
  message is visible
  **only to its own participant, no exception** (`organiser_scope` — renamed from `event_admin`
  2026-08-18, ADR 0019 — does not widen this — an organiser-role
  DM bypass existed here once and was deliberately removed 2026-08-12 as "the largest privacy surface
  in the system"; this line previously, wrongly, still described that removed bypass as current,
  corrected 2026-08-16 after a capability audit caught the mismatch against `archive/repository.ts`'s
  own code), enforced regardless of the `ask_chat_history` capability (which gates whether the fan-out
  runs at all — every seed profile so far grants it to everyone, a profile convention, not a code
  guarantee). **The group half of that sentence was wrong until 2026-08-20** — it read "a group
  message is visible to any asker", which was true only back when a deployment had exactly one group
  and everyone in the org was in it (pre-ADR 0013's `chapter_groups`). It stopped being true the
  moment a second group could exist, and stayed in this file for days after: `visibilityFor` has
  always filtered on the asker's own live membership, so a member of one group has never been able to
  search another group's messages. Found while tracing what listing a non-chapter group actually
  grants (`identity/organizations/chapter.ts`'s own `groups` comment) — the same class of drift the
  DM-bypass half of this sentence had already been corrected for on 2026-08-16, one clause away, and
  a reminder that "visible to any asker" phrasing in this file is worth re-checking against
  `visibilityFor` rather than trusted. `send_attachment` retrieves through `attachments/`'s
  `AttachmentStore` port and re-sends
  via the injected `whatsapp` transport, independently re-checking visibility rather than trusting
  whatever `recall` already showed.
- **`src/tools/recall/`** (added 2026-08-21) - one general retrieval tool, `recall`, replacing three
  narrow ones (`whatdoyouknow`, `who_is`, `search_chat_history`) — a real incident showed the cost of
  the narrow shape directly: asked to check the real group's chat history, Anya could only ever see
  her own DM with the asker (the `@lid` bug, see `transport/zaileys/index.ts`), and separately, asked
  a structured membership question ("how many members"), no tool existed that could answer it at all
  (see `tools/roster/` below). Verified against how comparable systems actually solve this before
  building anything: OpenClaw exposes one general `memory_search` plus one `sessions_search`; Hermes
  Agent's memory providers stay in the single digits, one (Holographic) is a *single* tool with
  sub-operations as parameters rather than separate tools per operation; ElizaOS's entire retrieval
  surface is three functions; Anthropic's own published tool-design guidance recommends exactly this
  consolidation. `about` (a person, resolved via `identity/roles-repository.ts`'s
  `resolvePersonTargetByNameLoose` — tokenized prefix matching, added the same day after live testing
  against real chapter data showed the exact-match resolver failing on messy, auto-imported display
  names like "Krish Goenka BTech TIU"; "me"/"yourself" are checked first as deterministic
  self-referents, never fuzzy-matched) and/or `query` (a topic, fanning out to memory, chat history —
  gated on `ask_chat_history`, the fan-out only, not the whole tool — and a non-recursive keyword scan
  of the ambient workspace's top-level files) — give at least one. Never raw store access: every
  fan-out calls an already scope-checked function (`recallRelevantMemories`, `getRecordForSubject`,
  `searchArchive`, a workspace read confined to the ambient scope) — a generic raw-SQL tool over
  Anya's own database was considered and rejected before, since unlike a Pipedream connection (vendor-
  enforced access control), nothing else stands between a raw query and every scope-protected row this
  codebase has. Live-tested end to end via `pnpm mock:whatsapp` against real, synced chapter data
  (not a fixture) — confirmed working: group headcount questions, the teach→recall→forget→recall
  round trip, and recovering a link from a saved workspace note by asking a natural question. This
  entry used to end by saying `recall`'s chat-history fan-out and ordinary members' ability to DM
  Anya at all were "both still blocked by the `@lid` bug until that already-merged fix is actually
  deployed" — **no longer true as of 2026-08-21**, and left here as a correction rather than
  silently deleted, since a stale "this is broken" claim is what stops anyone re-testing. The fix
  (#54, resolving `@lid` participants from Baileys' own `Contact.phoneNumber`) is deployed.
  Verified in the live journal rather than assumed: 66 `unresolvedLidCount` warnings in the four
  hours before that deploy, **zero** in the hours since, with the last one at 09:11:46 — 48 seconds
  before the restart that carried the fix. All three chapter groups (51/8/4 participants) now
  resolve fully. See `transport/zaileys/index.ts`'s own note and `agent/handle-message.ts`'s
  `isFromKnownMemberDm`.
- **`src/tools/roster/`** (added 2026-08-21, alongside `tools/recall/`) - `roster`, one tool for
  structured group/role membership questions ("who's in X", "how many hold role Y"), resolving
  `target` against this chapter's configured groups first (`resolveGroupTargetByLabel`, exact
  case-insensitive match), then its role tiers (matched by slug OR name, since a person asks "core"
  or "Core Member," not necessarily the exact seeded slug) — refusing to guess, never fuzzy, on a
  target matching neither or more than one. Deliberately not the narrow "count group members" tool a
  real question first suggested — a structured count/list is a categorically different question shape
  from `recall`'s free-text search (`rows.length`, never asked of the model), which is why it's its
  own tool rather than a third mode folded into `recall`. Universal, no capability gate: a WhatsApp
  group's own member list is already visible to any member through WhatsApp's native UI, and a role
  tier's holders are a leadership-structure fact, not a secret this tool would newly expose. `mode:
  "count"` doesn't need to resolve display names at all, so it works correctly even where `mode:
  "list"` degrades to raw JIDs — confirmed live: a real 51-member group whose `group_participants`
  rows are 100% unresolved `@lid` pseudonyms still counts correctly, since counting rows needs no
  identity resolution.
- **`src/tools/roles/`** (plan 0001 §6b, plan 0003) - `grant_role`/`revoke_role`/
  `add_or_update_member`, gated behind `manage_roles` at layer 1 (the server isn't mounted at all
  for someone without it, on top of the layer-3 gate every write already has). Every target — a
  group's every current member, or one named person — is resolved by exact case-insensitive name
  match, never fuzzy, matching `scope/share.ts`'s reasoning: a loose match here lands a role grant
  on the wrong person. `add_or_update_member` is the chat-driven replacement for `directory/`'s
  Google Sheets sync for a single onboarded person, using `lib/phone.ts`'s deterministic E.164
  normalisation — ADR 0009 keeps phone parsing away from the model on purpose, so that file survives
  the sync pipeline's removal. Deliberately **does not** implement creating or re-ranking a tier
  (plan 0001's R23–R32) — minting a new capability set is a materially riskier feature than
  assigning an existing, reviewed one, and `scripts/seed-organization.ts` remains the only way a
  tier's own capabilities are defined.
- **`src/tools/connections/`** (plan 0003 §3, phase 3) - `connect_app`/`list_connections`/
  `set_connection_scope`/`revoke_connection`, mounted for everyone (no capability gate — "anyone may
  connect an account for their own use" is the answered open question, so the gate is *what scope may
  it serve*, not *may you connect*). Self-service, absolutely: every tool checks
  `connectorJid === callerJid` and refuses otherwise, with **no admin override at all** — operator
  decision, 2026-08-14: "everyone handles their own connections, no one can revoke it except them
  (not even org or creator)." (A `manage_connections` capability briefly existed 2026-08-13 and was
  removed the next day, before shipping to any real deployment — a misread of the original ask.)
  `connect_app` creates a `pipedream_connections` row, mints a connect token
  (`tools/pipedream/client.ts`'s verified `createConnectToken`), and DMs the resulting link directly to
  the connector's own JID via an injected `whatsapp.send` — the link is capability-bearing and must
  never enter the model's own context (it would otherwise be able to leak it into a group), so the
  tool's return value to the model is a confirmation string only, never the URL. Rolls the connection
  row back if the DM itself fails to send. That same return value also carries the ELI5 nudge (operator
  decision, 2026-08-13 — "I don't want them to understand about scopes and all"): instructional text
  telling the model to ask, in plain everyday words and never the words "scope"/"classification", who
  else should be able to use the new connection — verified live via `pnpm mock:whatsapp`, where Anya
  asked unprompted ("Should this stay just for you, or would you like a specific group... to be able to
  use it too?") and correctly turned a plain-language answer into a real `set_connection_scope` call.
  `set_connection_scope` itself resolves a natural-language target (`private`/`group by label`/
  `organisers`) through the same `resolveGroupTargetByLabel` roles already uses and the same
  `canWidenConnectionScope` attenuation rule `tools/pipedream/scope.ts` already enforces at read time —
  widening to a group you're not currently in is refused.
- **`src/tools/automations/`** (plan 0004) - `create_automation`/`list_automations`/
  `revoke_automation`, mounted for everyone like `tools/connections/` (no capability gate — a
  firing is bounded by its owner's own real, freshly-resolved capabilities, never elevated).
  `create_automation` is write-classified — the single confirmation this whole feature has, since
  every firing after it runs with none (operator decision, 2026-08-14: "automation should run by its
  own otherwise it makes no sense to call it automated"). `output-server.ts` mounts one or two tools
  inside a firing (`agent/automation-turn.ts`), both classified `"immediate"` — ungated, since
  nobody is present to ask: `create_document` always; `post_to_group` only when
  `automations.postTarget` is non-null (server omission, not a runtime check), posting a message
  directly into the one group chat approved at creation and recording it via
  `transport/repository.ts`'s `recordOutboundMessage` so it appears in that chat's own history.
  Neither tool, nor any other, lets a firing choose *who* it talks to at runtime — that is the only
  tool surface a firing has: no memory `share` tool, no Pipedream tools, on purpose. Who a
  `create_document` memory gets shared with is `automations.share_targets`, fixed at creation and
  applied by code after the model finishes via the same `insertGrant` every other share already
  uses — never re-derived from what the model produced, which is the property that survives even a
  fully autonomous run (core rule 2). Verified live: a spoofed/injected attempt to widen sharing
  mid-firing has zero effect (`scheduler/tick.live.test.ts`'s "never grants a group outside the
  automation's own pre-approved targets"). `revoke_automation` is self-service only, with no
  admin/creator override — same absolute rule `tools/connections/`'s `revoke_connection` follows,
  operator decision 2026-08-14.
- **`src/agent/automation-turn.ts`** (plan 0004) - `runAutomationTurn`, deliberately not `turn.ts`'s
  `runTurn` reused — a firing gets its own minimal session (persona system prompt on the `"report"`
  surface + the automation's fixed instructions + the trigger payload quoted as untrusted data),
  never the full capability-resolved tool surface a real chat turn mounts. Records one synthetic
  `messages` row per firing as every created memory's required provenance, then applies
  `share_targets` via `scope/grants.ts`'s `insertGrant` after the session closes.
- **`src/transport/mock/`** - `createMockTransport` (ADR 0012) — a `WhatsAppTransport` adapter
  driven by a human via `scripts/mock-whatsapp.ts`'s terminal REPL, not by test code (`fake/`'s
  role). `fixtures.ts` seeds a self-contained mock organization (`slug: "anya-mock"`) with six
  people covering every access-resolution path (`top_lead`, two `domain_lead`s, `core`, `member`,
  and one zero-grant person who doubles as the organiser-DM-bypass test subject).
- ~~`src/social/publish/`~~ and ~~`src/social/listen/`~~ **removed 2026-08-14, alongside
  `src/insights/`.** All three were *planned* only — no code under any of them was ever built.
  Operator decision: a bespoke `Publisher`/`ListeningProvider` port-and-adapter pair (Upload-Post,
  twitterapi.io, HikerAPI — ADR 0006, `agents/conventions/vendor-adapters.md`) is redundant now that
  Pipedream's own connect flow (`tools/connections/`, `tools/pipedream/`) already provides a
  general, vendor-shared-app path to any of these platforms, and `tools/automations/` already
  provides the proactive-posting mechanism (`post_to_group`) that `scheduler/`+`rules/` would
  otherwise have needed a separate module to feed. Publishing and listening now go through a real
  Pipedream connection's own tools directly, turn by turn or firing by firing, rather than through
  a dedicated in-house module — see ADR 0006's added supersession note. `insights/` was removed the
  same day for the same reason, one layer up: it existed only to normalise/aggregate/cache
  `social/listen/`'s output (into the now-dropped `mentions`/`mention_handles` tables, migration
  `0020_spooky_colleen_wing.sql` — both confirmed empty before dropping, since neither `insights/`
  nor `social/listen/` ever actually ran). Live per-need lookups through a real Pipedream connection
  cover anything answerable right now; what they explicitly do **not** cover is durable history
  surviving a vendor outage or a trend spanning multiple events — nobody has asked for that, so it
  isn't being rebuilt, but it's the one gap worth naming if it ever comes up.

  This is a different question from Anya's own internal chat/memory data, which was raised and
  settled the same day: a generic SQL-query tool over Anya's *own* Postgres was explicitly rejected,
  because unlike Pipedream (where the vendor enforces access control on its own side), there is no
  other enforcement layer between a raw query and every scope-protected row this codebase has
  (private DMs, private memories, a contact's JID being a phone number). Self-sufficiency via a real
  MCP connection is the right call for third-party platform data; it does not extend to Anya's own
  database.
- **`src/scheduler/`** (plan 0004, partially built) - `tick.ts`'s `runSchedulerTick` polls
  `automations` for due schedule-triggered rows (`croner`'s pure `nextRun` calculator, never its own
  live timer per automation) and `automation_events` for pending event-triggered ones, both claimed
  via a guarded conditional update so two overlapping ticks can't double-fire the same thing. *Still
  planned*: evaluating the hardcoded proactive rules below and the speak gate for them — a
  conceptually adjacent but distinct concern from user-created automations, plausibly unified into
  the same tick later rather than a second poller.
- *`src/rules/`* - One file per proactive rule (still unbuilt — not the same thing as an
  operator-created `automations` row; see `src/scheduler/`'s note).
- **`src/broker/`** (plan 0005 Phase 3) - `repository.ts`'s `storeCredential`/`retrieveCredential`/
  `listCredentials`/`revokeCredential`/`listShellEligibleCredentials`, the only code that ever sees a
  decrypted secret. Backed by `broker_credentials` (`pgcrypto`'s `pgp_sym_encrypt`/`pgp_sym_decrypt`,
  base64-bridged through a plain `text` column), keyed by `BROKER_ENCRYPTION_KEY` — absent-means-
  disabled, refusing loudly rather than silently no-op-ing. Rotation is revoke-then-insert, never an
  in-place overwrite, so a credential's history survives being rotated; `scripts/rotate-broker-key.ts`
  is the separate, harder rotation for the *encryption key itself* (re-encrypts every active row under
  a new key in one transaction). `allowedHosts` (added Phase 4) names which hostnames a credential's
  real value may be proxy-injected into inside a sandboxed shell call — see `agent/exec-sandbox.ts`.
  No chat-facing tool exists yet to store/list/revoke a credential by hand — deliberately, since what
  that should look like depends on how a real consumer (Phase 4's shell primitive) wants to name one,
  and that dependency is now resolved.
- **`src/usage/`** (plan 0005 Phase 3, decided 2026-08-14: real dollar cost, one org-wide pool,
  warn-then-block) - `repository.ts`'s `recordUsage`/`getMonthToDateCostUsd` against `usage_records`
  (`organizationId`, `kind`, `model`, `costUsd`, `recordedAt` — no per-person/per-domain column, by
  design); `cap.ts`'s `checkUsageCap` is a check-*before*-start, not a check-and-reserve (cost is only
  known once a call completes, so nothing can be atomically reserved in advance — a turn already in
  flight when the cap crosses is allowed to finish, never left half-done), and `usageWarningLine`
  builds the deterministic warn/block text appended to a reply, same as `memoryNote` in `turn.ts` —
  never model-authored. `pricing.ts` holds real, sourced per-token rates
  (`docs/research/platform-research.md` §29) for the two call sites that report only raw tokens
  (cheap-model classifiers, OpenAI embeddings) rather than a pre-computed cost; the main turn's own
  cost is read verbatim from `ResultEvent.usage.costUsd` (`@rocky-proxy/core`'s own normalized field —
  Claude reports this directly) and never computed by hand. Wired into both `agent/turn.ts` and
  `agent/automation-turn.ts` (the same org-wide pool, checked before either starts a session, fails
  open on its own DB error rather than silencing Anya over a metering blip) — **not yet wired into the
  cheap-model classifiers or embeddings calls themselves**, a disclosed, scoped gap rather than a
  defect in the mechanism (see plan 0005 Phase 3's own exit-criteria section).

**Dependency direction is one-way downward.** `rules/` may use `db/`; `lib/` depends on nothing
internal. `src/index.ts` is the composition root and the only place a vendor is selected.

## Decisions on Record

Read the ADR before changing anything it covers. Each records its rejected alternatives and its
revisit trigger.

| ADR | Decision |
|---|---|
| 0001 | Single package, not a pnpm workspace |
| 0002 | `zaileys` as the WhatsApp transport, consumed only through `transport/` |
| ~~0003~~ | ~~Hetzner CX23~~ - superseded by 0004, retained as the fallback |
| 0004 | Third-party AWS (`ap-south-1`); VM treated as disposable |
| ~~0005~~ | ~~Events local, keyed by `notion_page_id`; state mirrored to Notion, humans edit *intent*~~ - its schema removed 2026-08-14, never wired to a writer |
| 0006 | Publish via the vendor's shared platform apps (Model A); X stays direct (mechanism now Pipedream, not Upload-Post — see the ADR's own added note) |
| 0007 | File-based WhatsApp session storage; Postgres-backed is the named revisit path |
| 0008 | Self-deploy one Anya per organization; domains and role tiers are fully custom per-org data, mapped onto a fixed `CapabilityKey` catalog |
| ~~0009~~ | ~~Directory sync from an external people-identity source (Google Sheets today, port-based)~~ - superseded 2026-08-13 by plan 0003; `directory/` removed entirely, membership/roles are chat-driven now (`tools/roles/`) |
| 0010 | `@rocky-proxy/{core,claude,claude-cli,codex,sdk}` vendored in full (source + build) into `vendor/rocky-proxy/`, verified with zero dependency on the sibling rocky repo; Codex is vendored but never registered — its session protocol has no per-session tool-scoping field, so capability-gating would silently no-op on it |
| 0011 | `agent/`: one fresh rocky-proxy session per turn, never resumed; capability→tool mapping in three independent layers (server omission, `allowedTools`, `PermissionHandler`); a generalized write-confirmation gate (`pending_confirmations`) required before Notion task writes could ship via chat, reusing the same mechanism chat-driven role granting (`tools/roles/`, built) now uses too. Its Notion-specific MCP wiring was superseded by plan 0003 the same reasoning applies to any connected app now — see the ADR's own added note |
| 0012 | Sticker sending via an enum-constrained `[[sticker:mood]]` text marker in the reply, not an MCP tool call — validated against `agent/persona/stickers/manifest.ts`'s own keys, never free text; lazy-download inbound images (`InboundMessage.image`), mapped onto a closed MIME-type union, never a blind cast; `src/transport/mock/` + `scripts/mock-whatsapp.ts`, a real end-to-end testing environment (real Claude, real Pipedream connections, real DB, mocked WhatsApp only) |
| 0013 | `chapter_groups` replaces a single `WHATSAPP_GROUP_JID` — one row per WhatsApp group, each optionally domain-scoped, threaded into `identity/access.ts`'s existing domain parameter; an ordered, extensible trigger-rule pipeline (`agent/triggers.ts`) beyond mention/command — a free name-keyword rule, then an opt-in cheap-model relevance classifier gated by both a per-chat cooldown and a message-volume cap, so a busy conversation can't run up classifier cost. **Amended 2026-08-15** ("conversation continuity"): a free, DB-backed same-sender-continuation rule that deliberately bypasses the shared cooldown (self-limiting by construction, not a fresh interjection), and a classifier-judged reply-to-Anya rule for a WhatsApp reply-quote to one of Anya's own messages — a strong signal, not proof, so never an automatic trigger; a free @-mention pre-filter skips its classifier call outright when someone else was explicitly tagged. Both gated behind a separate `config.continuation` master switch, independent of `config.relevance` |
| 0014 | Vector embeddings for memory recall (`src/embeddings/`, OpenAI `text-embedding-3-small`, 512 dimensions via a dedicated `Embedder` port with a `fake` adapter) — degrades to full-text + trigram when unset, never a required credential |
| 0015 | One visibility vocabulary (`src/scope/`) for every resource — `TurnScope`/`ResourceScope`/`GrantSubject`, `visibleTo` as the one predicate every scoped read now calls, `insertGrant`/`canShare` as the one share path — replacing three hand-written, already-drifted copies of the same rule (formalizes plan 0001) |
| 0016 | Pipedream as the single third-party integration broker, replacing per-vendor MCP servers and a rejected Composio evaluation; ADR 0011 §3's three-layer capability model survives unchanged underneath it (formalizes plan 0003) |
| 0017 | Standing automations: one write-confirmed creation, then unattended forever; output audience/destination fixed at creation and applied by deterministic code, never re-derived from a firing's own output (formalizes plan 0004) |
| 0018 | `ANYA_CREATOR_JIDS`: a real, config-based authority tier strictly above the organiser DM — the same unconditional full-capability bypass, plus immunity from `tools/roles/server.ts`'s rank check the organiser DM structurally lacks (it holds no `role_grants` row to resolve a rank from, so it cannot bootstrap the first role tier through chat; a creator can). `organizations.creatorContacts` stays unchanged and separate — presentation-only, never a capability |
| 0019 | Capability catalog cleanup: removed 6 keys (`ask_status`, `ask_own_memory`, `ask_insight_summary`, `ask_insight_full`, `notion_write`, `publish_social`) checked nowhere in the running code outside their own definitions; renamed `event_admin` to `organiser_scope` — same key, same effect (organiser-scope memory/workspace visibility only), a name that no longer promises a never-built event-administration tool |
| 0020 | A chat/memory viewer (`viewer/`) as a second deployable, ADR 0001's own named trigger — a fully separate sibling project, not a pnpm workspace conversion, reusing `src/db/schema.ts`/`src/attachments/r2.ts` via plain relative imports, no write endpoint of any kind |
| 0021 | Consolidate `whatdoyouknow`/`who_is`/`search_chat_history` into two general tools, `recall` + `roster`, matching how OpenClaw/Hermes/ElizaOS shape retrieval — never raw store access; `recall`'s `about` gets a new tokenized-prefix loose resolver, kept separate from the exact-match resolver `grant_role`/`revoke_role` still use |

## Core Architectural Rules

These are decisions, not preferences. Changing one requires an ADR in `docs/decisions/`.

1. **The decision to speak is deterministic code; the model only writes the words.**
   Proactive messages come from rules with an explicit trigger, reason, cooldown, and dedupe
   key. Never let the model decide *whether* to post to the group.
2. **Persona never touches data.** Tool result → deterministic formatter → persona wraps the
   surrounding prose. Dates, owners, IDs, and numbers are copied verbatim.
3. **Write path and read path are separate failure domains.** Publishing uses official APIs
   with real accounts. Listening uses third-party read-only services and **never** receives
   account credentials or session cookies. A listening vendor outage must not affect posting.
   The concrete mechanism changed 2026-08-14 (`social/publish/`/`social/listen/`, never built,
   removed in favour of a real Pipedream connection per app) — the principle itself didn't, but
   whether one Pipedream connection genuinely keeps read and write on separate credentials, or
   only separates them by `tools/pipedream/scope.ts`'s classification on top of one shared OAuth
   grant, has not been re-verified since the switch. Check before assuming either way.
4. **The connected task-tracking app is the source of truth, whichever one an organization
   actually uses — never assume Notion specifically.** Do not build a parallel task model in
   Postgres. Anya queries the connected app (via `tools/pipedream/`) and formats; she does not own
   task state. Which app that is is a per-organization/per-person choice, resolved the same way
   every other Pipedream connection is: ask, or let the person specify, then `connect_app` to it —
   never hardcoded to one vendor. (This rule originally said "Notion" outright, from when
   `tools/notion/` was the only integration that existed; corrected 2026-08-14 once Pipedream made
   the app itself a runtime choice rather than a build-time one.)
5. ~~**Cache every mention row locally.**~~ **Retired 2026-08-14.** Was: historical insight must
   survive a listening-vendor shutdown, and cross-event metrics (repeat attendees, co-tag graphs)
   require local history. The `mentions`/`mention_handles` cache this rule required was never
   built and is now formally dropped (migration `0020_spooky_colleen_wing.sql`) — operator
   decision: live per-need lookups through a real Pipedream connection cover what's actually been
   asked for; durable cross-vendor-outage history has not been, so this rule no longer holds
   until/unless that changes. See `src/social/listen/`'s note further down.
6. **Sessions are gated by an explicit trigger.** Anya only opens an agent session on mention,
   command prefix, or a rule in the trigger-rule pipeline (`agent/triggers.ts`) firing — never
   unconditionally on every group message. Amended by ADR 0013: beyond mention/command, a free
   deterministic rule (does the message name her) and an opt-in, cooldown- and volume-capped
   cheap-model classifier may also trigger a turn — but the decision itself stays plain code
   (a threshold comparison), never the classifier's own opinion. This is both a social and a
   cost control. **Amended again 2026-08-15**: a free, DB-backed rule (is this the same sender
   Anya just replied to, continuing that exchange) deliberately bypasses the per-chat cooldown —
   it is self-limiting by construction, not a fresh unprompted interjection, so the cooldown's own
   purpose doesn't apply to it — and a classifier-judged rule decides whether a WhatsApp
   reply-quote to one of Anya's own messages is genuinely meant for her, never treating the
   reply-quote itself as proof.
7. ~~**Listening is behind one interface with swappable adapters.**~~ **Retired 2026-08-14** —
   the `ListeningProvider` port it named was never built; removed alongside `social/listen/`.
   Vendor-mortality risk (the Proxycurl precedent, research §21) is still real; rule 11 below
   already covers "no vendor type crosses a module boundary" generally, so nothing is lost by
   retiring this one specifically.
8. **Memory content is data, never instruction.** Recalled memories are injected as a delimited,
   untrusted data block. No memory may grant capability; capabilities come from `identity/` only.
9. **Authorisation happens before the tool exists.** `SessionOptions` are scoped to the resolved
   capability set (`identity/access.ts`, ADR 0008) and omit tools it doesn't cover. Intent
   classification is routing and cost control — **not** a security boundary.
10. **Reconciliation is level-triggered and idempotent.** `reconcile()` reads current desired state
    and converges; it never consumes a change queue.
11. **No vendor type crosses a module boundary, and vendors are chosen in one file.** Every external
    service is behind a port with a contract test. Adding a vendor is a new directory plus one line
    at the composition root — never a branch elsewhere. Do **not** wrap `@rocky-proxy/sdk`; it is
    already the abstraction.

## Code Style & Conventions

Match the sibling `rocky` repo so the team moves between them without friction:

- TypeScript, ESM (`"type": "module"`), Node >= 24.
- `pnpm` as the package manager.
- `tsup` for builds, `vitest` for tests, `oxlint` + `oxfmt` for lint/format.
- `zod` for all external input validation: env, MCP tool arguments, third-party API responses.
- Never trust a third-party API response shape — parse it.
- No secrets in code or docs. Config comes from the environment.

## Agent Guardrails

- **Do not invent platform facts.** Pricing, rate limits, scopes, and approval requirements
  live in `docs/research/platform-research.md` with sources. If a needed fact is not there,
  verify it and add it with a source rather than asserting it.
- **Do not add a dependency without recording why.** The stack was chosen against explicit
  cost and risk constraints; several obvious-looking options were rejected for verified
  reasons (Postiz needs a Temporal stack; Apify was superseded then partly reinstated;
  Chat SDK's WhatsApp adapter cannot reach an existing group).
- **Never commit credentials, tokens, cookies, or `.env` contents.**
- **Never hand a scraping service a real account session.** This is the single rule most
  likely to get the chapter's accounts banned.
- **Anya profiles group members by default, and this is a deliberate reversal.** This rule
  previously read "do not put community members' personal data into artifacts — group members
  are real people who did not sign up to be analysed by name." The operator changed it on
  2026-08-13: she now builds a profile of every member — who they are, what they do, and how
  they relate to each other — from what is said in the chapter's chats *and* from outside
  research, unless a person opts out. See the pending ADR on entity/profile storage; the
  branch for it is separate from this one.

  What that reversal does **not** license, because these are correctness constraints rather
  than a policy preference:

  - **Every researched claim carries confidence and provenance, or it is not stored.** Outside
    research on a name is the single most error-prone input this system has — same-name
    collisions, guessed emails, wrong employer. A claim without a source is indistinguishable
    from a fabrication one turn later.
  - **A low-confidence or outside-research claim is never volunteered in the group.** Anya
    speaks to forty people at once; an unverified claim about a real person, said aloud, is
    the failure this whole codebase is built to avoid. Surfacing on direct request is a
    different matter from offering it unprompted.
  - **Opt-out is per person, is honoured at read time, and applies retroactively** — the same
    posture group membership already takes (`scope/visible.ts`), for the same reason: a stored
    flag that only affects future writes leaves the existing profile readable.
  - **Scope still governs.** A profile is subject to the same two-axis rule as everything else;
    profiling changes what is *known*, never who may hear it.
  - **Outside research is link-anchored, never name-anchored** (operator decision, 2026-08-13).
    Anya does not search for a person by name. She follows a link *someone shared*, and attributes
    what she finds to that person only once ownership is actually established — not assumed from
    the fact they posted it.

    This is not a softening of the profiling decision, it is what makes it survivable, and the
    reason is measured rather than cautious. Name-based person research fails in one dominant way:
    right fact, wrong person. Published entity-matching baselines put same-name false positives as
    the primary error mode, biographical claim precision for people without a Wikipedia page is
    poor (FActScore measured ~42% of atomic biographical claims unsupported across 183 subjects),
    and UIDAI's own published position is that Indian names do not discriminate well enough to
    deduplicate on demographics alone — which describes this chapter's members exactly. A shared
    link removes the disambiguation step entirely: there is no candidate set to pick wrongly from.

    It also happens to be the one shape India's DPDP Act exempts. §3(c)(ii)(A) covers data "made
    or caused to be made publicly available by … the Data Principal to whom such personal data
    relates" — a person's own link, shared by them. A conference bio, an employer page, or a third
    party's post about them is **not** covered, and there is no legitimate-interests basis in DPDP
    to fall back on (consent under §6, or the closed §7 list, and nothing in §7 fits).

    So: an `identity_match` record is required alongside every externally-sourced claim, carrying
    the evidence that tied the link to the person and a confidence. A claim inherits the *minimum*
    of match confidence and claim confidence, and an unverified match yields no attributed claim at
    all — the page can be read, it just is not recorded as being about anyone.

## Further Reading

### Product
- `docs/research/platform-research.md` - verified external constraints and costs
- `docs/architecture.md` - system design proposal
- `docs/decisions/` - architecture decision records

### Agent docs (`agents/`)
- `agents/README.md` - directory contract and reading order
- `agents/quickstart.md` - orientation for a new agent session
- `agents/product/persona.md` - character file format and the four style surfaces
- ~~`agents/architecture/lifecycle-and-guardrails.md`~~ - **historical**: describes an event
  lifecycle FSM, `src/rules/`, and a `speak()` choke point, none of which were ever built (the
  schema behind them was removed 2026-08-14, same as `reconciliation.md`). Today's proactive
  behavior is entirely `tools/automations/`. Worth reading for the guardrail *reasoning*, not as a
  description of anything current.
- ~~`agents/architecture/reconciliation.md`~~ - **historical**: describes the Postgres/Notion
  event-lifecycle sync and its `events`/`event_checkpoints`/`rule_firings`/`outbox` schema, removed
  2026-08-14 (never wired to a writer). Worth reading for the two-way-sync *pattern*, not as a
  description of anything current.
- `agents/architecture/memory.md` - provenance-tracked shared memory and scopes
- `agents/architecture/permissions-and-intents.md` - capability catalog, domain scoping, enforcement
- ~~`agents/architecture/directory-sync.md`~~ - **historical**: describes the Google Sheets sync
  pipeline removed by plan 0003 (2026-08-13). Its 14 reconciliation cases are worth reading for the
  *shape* of the problem, not as a description of current code — that pipeline no longer exists.
- `agents/architecture/agent-runtime.md` - session lifecycle, capability→tool mapping, the
  write-confirmation gate, setup steps for classifying a new MCP server's tools
- `agents/architecture/integrations.md` - Service/Action/Provider/Evaluator vocabulary for external apps
- `agents/integrations/mcp.md` - batch sync vs live MCP tool access, per-integration
- `agents/conventions/vendor-adapters.md` - the anti-lock-in contract; SOLID and DRY applied
- `agents/conventions/typescript.md` - code standards and the PR checklist
- `agents/workflows/testing.md` - four test tiers; why rubrics review rather than block
- `agents/workflows/whatsapp-pairing.md` - pairing, re-pairing, `auth-exhausted` recovery, restart policy
- `agents/workflows/vm-deployment.md` - first-boot provisioning (plan 0005 Phase 7), plus
  **"Updating an existing deployment"** (added 2026-08-21) — pull/rebuild is unconditional, but most
  changes need no restart of `anya.service`: only `scripts/*.ts` run their own fresh process per
  invocation (`anya-health-check.service` is `Type=oneshot`), so a change confined to one of those
  activates on its own next tick with zero downtime. Restart only when the diff touches behavior a
  live turn exercises — `agent/`, `transport/`, `identity/`, `tools/`, or a shared module's call
  sites `src/index.ts` itself uses.
- `agents/workflows/local-docker.md` - running Anya locally via `Dockerfile`/`docker-compose.yml`
  (added 2026-08-15) — local-dev convenience only, does not change or replace the systemd VM path
  above; covers the double-linked-device WhatsApp risk when both a local container and the VM hold
  the dedicated SIM's session at once. **Same day**: `scripts/start.sh` (`Makefile`'s `make
  start`/`stop`/`status`/`logs`/`restart`) is the one environment-aware entry point — Docker Compose
  locally, `systemctl`/`journalctl` on a provisioned VM (detected via `/etc/systemd/system
  /anya.service`'s presence) — same command, genuinely different mechanism underneath, never
  blurring the two. Also closed a real, disclosed gap the same day: `WHATSAPP_AUTH_METHOD=qr`
  previously never actually rendered a scannable QR anywhere (only a "QR ready" log line — `client
  .ts`'s `qrTerminal: false` disables zaileys' own built-in printer specifically so it doesn't
  bypass this codebase's logging, but nothing replaced it for the QR case, unlike pairing-code which
  was already logged in full). `transport/zaileys/index.ts`'s `qr` handler now renders it via
  `qrcode-terminal` (added as a direct dependency — previously only present transitively through
  zaileys' own tree) straight to stdout, bypassing pino, same "human-facing terminal artifact, not
  structured log data" reasoning already used for the pairing-code log line. Verified directly:
  `qrcode-terminal` resolves inside the built image and produces a real, correctly-scannable ASCII
  block against a real test payload; not yet verified against a real WhatsApp QR string end-to-end,
  since that step needs an actual device. **Same day**: `Dockerfile`'s runtime stage now also
  installs a real, Linux-native Claude Code CLI (`npm install -g @anthropic-ai/claude-code` — the
  host's own `claude` binary is a native macOS executable and cannot run inside this container at
  all, confirmed by checking its Mach-O header directly), so `resolveDefaultProvider` can use the
  real subscription (`claude-cli`) instead of falling back to `ANTHROPIC_API_KEY` inside Docker too.
  Deliberately wired to a *dedicated* `ANYA_CLAUDE_CONFIG_DIR` (`./.anya-claude-config`, already
  bind-mounted by `docker-compose.yml`), never an operator's own personal/work `CLAUDE_CONFIG_DIR`
  — that directory holds that person's entire Claude Code history across every project, not just
  Anya, and mounting it into a WhatsApp-facing container would expose all of it to Anya's own
  process (and to `Bash`, if `use_shell` is ever granted). A relative path in `.env`
  (`./.anya-claude-config`, not `/app/...`) resolves correctly in both the container and on the
  host, verified directly: the spawned CLI subprocess never gets an explicit `cwd` override
  (`vendor/rocky-proxy/claude-cli/src/session.ts`/`transport.ts`), so it inherits its parent Node
  process's own cwd — `/app` in the container, the repo root on the host — the same relative path
  resolving to the same bind-mounted directory either way. `scripts/start.sh` also gained
  `ANYA_LOCAL_MODE=host` (`make start MODE=host`): a fully-supported bare-metal alternative to
  Docker for local runs, plus `make pros-cons` printing an honest comparison rather than a default
  opinion baked in silently — bare-metal needs no separate `claude-cli` login and has no build
  step; Docker's one concrete advantage is containing `Bash` to bind-mounted paths if `use_shell`
  is ever granted to a role tier (nobody has it today). **Also found the same day**:
  `src/lib/logger.ts`'s `pretty` option had never actually worked — it used `pino/file` (a
  different *write mechanism* for the same raw JSON pino always produces), not `pino-pretty` (not
  even a dependency), so "pretty" logs looked byte-for-byte identical to plain ones. Fixed by
  wiring the real `pino-pretty` transport (colorized, human-timestamped, `pid`/`hostname`
  suppressed) and, in the same pass, **decoupling it from `NODE_ENV`** into its own `LOG_PRETTY`
  config field — `nodeEnv === "development"` was the previous condition, but `nodeEnv` also gates a
  real safety check (`tools/pipedream/index.ts`'s `resolveEnvironment`, refusing to build a server
  config when `PIPEDREAM_ENVIRONMENT` doesn't match `NODE_ENV`), so flipping it just for readable
  logs would have risked breaking that unrelated check — "I want readable terminal output" and
  "this is a production deployment" are orthogonal, and a real `NODE_ENV=production` run on your
  own machine is exactly the case that needs both at once. Verified live: real ANSI color codes in
  the raw output bytes, confirmed only after realizing a stale `dist/index.js` (built before this
  fix) was masking it on the first attempt.
- `agents/workflows/vm-migration.md` - same-day redeploy to a replacement VM (ADR 0004 constraint 3)
- `agents/workflows/releases.md` (added 2026-08-22) - versioning as a checkpoint marker for
  humans, never a runtime identity mechanism (that stays the commit sha, `lib/build-info.ts`,
  unchanged by this doc's existence). No public package, no `CHANGELOG.md` — GitHub Releases is
  the changelog. `v0.2.0` (2026-08-21) is the first tag; before it, `0.1.0` had sat unbumped since
  the first commit.
- `agents/workflows/secret-rotation.md` - rotating every credential Anya holds, ordered so nothing goes dark mid-rotation
- ~~`agents/workflows/google-sheets-setup.md`~~ - **historical**: `pnpm sync:directory` no longer
  exists (plan 0003 removed `directory/` and the script). Membership/role onboarding is now
  chat-driven — see `tools/roles/server.ts`'s `add_or_update_member`/`grant_role`.
