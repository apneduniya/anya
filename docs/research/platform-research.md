# Anya (GDG WhatsApp agent) — verified repo research

All repo figures pulled live via `gh api` on 2026-08-10. Every repo named here has a
verification line behind it. Anything I could not verify is marked UNVERIFIED.

## 1. WhatsApp transport — you already have the right one

| Repo | Stars | Last push | License | Open issues | Note |
|---|---|---|---|---|---|
| `wwebjs/whatsapp-web.js` | 22,376 | 2026-08-09 | Apache-2.0 | 98 | **already in use** (v1.34.6) |
| `WhiskeySockets/Baileys` | 10,651 | 2026-08-09 | MIT | 345 | WebSocket, no Chromium |
| `evolution-foundation/evolution-api` | 9,249 | 2026-07-14 | NOASSERTION | 178 | HTTP API wrapper |
| `devlikeapro/waha` | 7,197 | 2026-08-05 | Apache-2.0 | 463 | HTTP API, 3 engines (incl. WEBJS) |

Note: `pedroslopez/whatsapp-web.js` now redirects to the `wwebjs` org.

**Recommendation: keep whatsapp-web.js.** It's the most-starred, pushed yesterday, and this
repo already captures group messages with sender attribution (`bot.manager.ts:213-224`).
Baileys' only real win is dropping Puppeteer (lower RAM); not worth a rewrite.

### Group role data is already available — no repo needed
`GroupChat.js` defines `GroupParticipant` with `isAdmin` and `isSuperAdmin` (lines 9-10),
exposed via `chat.participants`. Combined with this repo's existing `ContactModel.tags`,
that's a complete role store with zero new dependencies.

### Official Cloud API does NOT fit (verified against Meta docs)
Meta's Groups API is GA but: **8 participants max**, Official Business Account required,
invite-link-only joining, no participant-add endpoint, 1 Cloud API business per group, and
it only manages groups it creates. A GDG group is far bigger and already exists →
unofficial library is the only viable path.

### Ban risk
whatsapp-web.js and Baileys are both unofficial automation and violate WhatsApp ToS. Bans
on the linked number happen. **Use a dedicated SIM, never a personal number.**

## 2. Social posting — Postiz, and it's better than expected

`gitroomhq/postiz-app` — ⭐34,453, pushed 2026-08-09, **AGPL-3.0**, 242 open issues.

Verified by directory listing (`libraries/nestjs-libraries/src/integrations/social`): ~33
provider files covering ~30 distinct platforms, including: x, linkedin (+ linkedin.page), instagram (+ standalone), tiktok,
youtube, threads, facebook, reddit, discord, slack, telegram, mastodon, bluesky, pinterest,
devto, hashnode, medium, wordpress, nostr, farcaster, twitch, tumblr, vk.

**Two findings that matter:**

1. **The public API is NOT tier-gated on self-host.** `public.auth.middleware.ts` gates with
   `if (!!process.env.STRIPE_SECRET_KEY && !org.subscription)`. Both self-host templates ship
   the key **empty** — `.env.example:102` has `STRIPE_SECRET_KEY=""` and `docker-compose.yaml:95`
   has `STRIPE_SECRET_KEY: ''`. Empty string is falsy in JS, so the gate short-circuits by
   default on a stock self-host deploy — an API key alone gets you
   `/public/v1`: `POST /posts`, `GET /posts`, `POST /upload`, `GET /find-slot/:id`,
   `GET /integrations`, `DELETE /posts/:id`.

2. **Postiz ships its own MCP server.** `libraries/nestjs-libraries/src/chat/start.mcp.ts`
   builds an `MCPServer` (`@mastra/mcp`) named "Postiz MCP", HTTP transport at `/mcp-oauth`,
   authenticated by the same API key (`pos_` prefix) or OAuth token. This drops directly into
   rocky-proxy `SessionOptions.mcpServers` as `{ type: 'http', url, headers }` — **zero custom
   client code** for Anya to schedule and publish posts.

**License caveat:** AGPL-3.0. Fine for internal/self-hosted GDG use. If you ever expose a
modified Postiz over a network to others, AGPL §13 obliges you to offer the source.

Alternative: `inovector/mixpost` — ⭐3,497, pushed 2026-03-16, MIT, 33 issues. Laravel/PHP.
More permissive license, ~5 months since last push, smaller platform set. (`mixpost/mixpost`
does not exist — 404.)

### Platform approval reality — the real bottleneck
Postiz gives you the plumbing; the platforms gate the tap.
- **Instagram**: Business/Creator account + `instagram_business_basic` +
  `instagram_business_content_publish`, both via app review with screencasts; Advanced Access
  needed to post for accounts you don't own; ~2-4 weeks per submission.
- **TikTok**: unaudited clients are forced to **private-only** visibility, capped at 5 users
  per 24h. Public posting needs a *second*, separate Content Posting API audit.
- **Realistically automatable today**: X, LinkedIn, Discord, Telegram, Mastodon, Bluesky,
  Reddit, dev.to, Hashnode.

## 3. Notion — the highest-leverage find

`makenotion/notion-mcp-server` — ⭐4,584, pushed 2026-07-25, MIT, 182 open issues.
npm: `@notionhq/notion-mcp-server` v2.5.1. **Official Notion.**

Two auth paths, both verified in README:
- **stdio (recommended)**: `npx @notionhq/notion-mcp-server` with `NOTION_TOKEN=ntn_...`
  (internal integration secret). Share the specific Notion page/DB with the integration.
- **hosted OAuth** at `mcp.notion.com` — no token juggling.

This means **"who's doing what, when" needs no repo and no new data model.** Notion stays the
source of truth; Anya queries it through MCP tools and formats the answer. Do not build a
parallel task model in Mongo — it will drift.

Reminders then become a cron over Notion queries. This repo already runs `cron` ^4.3.1 with a
per-minute tick (`src/crons/index.cron.ts`) and send paths that accept `...@g.us` JIDs
(`campaign.cron.ts:36`) — so group reminders work today via the API, though the admin UI
strips non-digits (`public/js/admin/scheduled.js:52`).

## 4. Prior art for "WhatsApp + Claude Agent SDK" — essentially none

| Repo | Stars | Last push |
|---|---|---|
| `dsebastien/whatsapp-claude-agent` | 39 | 2026-02-09 |
| `lharries/whatsapp-mcp` | 6,135 | **2025-07-13 (13 months stale)** |
| `verygoodplugins/whatsapp-mcp` | 139 | 2026-08-08 |

There is nothing mature to fork. Also note the *architecture* of those MCP servers is wrong
for Anya: they expose *your* WhatsApp as a tool the model calls. Anya needs the inverse —
WhatsApp as an inbound event source driving an agent loop, replying via `client.sendMessage`.
That's what this repo's `bot.manager.ts` already is.

## 5. Permissions — correcting a wrong assumption

rocky-proxy's `PermissionHandler` gates **what the agent may do** (Bash, file edits, MCP
calls). `PermissionRequest` carries **no identity of the requesting human** — no sender field.
It is *not* the per-sender ACL.

Correct two-layer wiring:
1. **Identity → role** (yours to write): sender JID → role, from
   `chat.participants[].isAdmin/isSuperAdmin` + `ContactModel.tags`.
2. **Role → capability**: build per-role `SessionOptions` — `allowedTools`,
   `disallowedTools`, `mcpServers` (organiser sessions get Postiz MCP; member sessions don't),
   `systemPrompt`, `permissionMode`.
3. **`PermissionHandler` as the backstop**, not the gate.

rocky-proxy supports all of this: `SessionOptions` has `mcpServers` (stdio/sse/http),
`allowedTools`, `disallowedTools`, `permissionMode`, `systemPrompt`, `agents`, `skills`,
`resume`/`forkSession`, `effort`, `env`, `providerOptions`. Live MCP swapping via
`session.setMcpServers()` where `capabilities().mcpRuntime` is true (both Claude paths).

## 6. Anya's personality — no repo

This is `SessionOptions.systemPrompt`. No repo does it better than a well-written prompt.

One operational warning: character voice and machine-parseable output fight each other. Keep
operational payloads structured (task lists, ISO dates, IDs) and let the persona wrap them —
otherwise "heh, Anya knows!" starts replacing the deadline.

## 7. Two gaps in this repo to fix first (no repo solves either)

1. **Message-type filter.** `app.config.ts:90-95` limits `getSupportedMessageTypes()` to
   `TEXT` and `VOICE`, and `handleMessage` returns early *before* persisting anything else.
   Images, documents, and polls never reach Mongo — Anya would be blind to them.
2. **Trigger gate.** Wiring every inbound group message to a Claude Agent SDK session is both
   expensive and socially wrong in a busy GDG group. Anya needs a mention/prefix condition in
   `handleMessage` before a session is created.

## 8. Addendum — Chat SDK (`vercel/chat`) + zaileys, evaluated

Verified 2026-08-10.

**Chat SDK itself is real and mainstream.** `vercel/chat` — ⭐2,274, forks 282, pushed
2026-08-10, MIT, created 2025-12-22, 36 open issues. npm `chat` v4.37.0. First-party adapters:
slack, teams, gchat, discord, telegram, twilio, x, instagram, messenger, github, linear,
notion, web, whatsapp. Peer deps (`ai` ^6/^7, `workflow` ^5.0.0-beta.35, `zod`) are all marked
**optional** in `peerDependenciesMeta` — you don't pull the beta unless you use that layer.
Default scaffold is a **Next.js webhook route** (`create-chat-sdk`).

Do NOT cite npm downloads for `chat`: the package was created **2013-03-07** with 79 versions
starting at `0.0.1`, so Vercel adopted an existing generic name and the weekly-download figure
is contaminated by legacy traffic. Stars + Vercel ownership + 14 first-party adapters are the
honest evidence that it's real.

**The official WhatsApp adapter cannot do what Anya needs.** `@chat-adapter/whatsapp` v4.37.0
is explicitly "WhatsApp **Business Cloud API** webhooks, interactive messages, and templates."
Per Meta's own docs (§1 above), that path caps groups at 8 participants, requires an OBA, is
invite-only, and only manages groups it creates. A GDG group is out of scope for it.

**So the WhatsApp path is the community adapter, and it is very young:**

| Package | Version | ⭐ | npm dl/week | Created |
|---|---|---|---|---|
| `chat-adapter-zaileys` | 0.2.3 | 2 | 66 | 2026-07-05 |
| `zaileys` | 4.8.5 | 66 | 443 | 2025-05-13 |
| `whatsapp-web.js` | 1.34.6 | 22,376 | 102,042 | — |
| `baileys` (unscoped) | 7.0.0-rc14 | 10,651 | 860,682 | — |

Dependency chain for the proposed path:
`chat-adapter-zaileys@0.2.3` → peer `zaileys >=4.7.0` → `baileys ^7.0.0-rc13`
(**release candidate**).

Three layers, two of them pre-1.0 or pre-release, wrapping the one part of the system WhatsApp
actively works to break. `chat-adapter-zaileys` and `zaileys` are the same maintainer
(`zeative`) — single-maintainer bus factor on the transport.

**Concession — zaileys DOES give you the role source.** I expected this to be the killer
objection and it isn't. `docs/content/groups.mdx:120` says `metadata()` returns "participant
list, admin flags", with a worked example at line 130: `meta.participants.filter((p) => p.admin)`.
`isAdmin` appears in `src/domain/group.ts` and `src/events/decoders/groups.ts`. So requirement
#4's role source survives on this path.

**Chat SDK core has no permissions layer.** A code search for `permission` under
`packages/chat/src` returns **0** results. The per-sender role logic is yours to write either
way — Chat SDK does not save you that work.

**`@chat-adapter/notion` is not a Notion data client.** Its own description: "participate in
page and block comment discussions" — Notion as a *chat surface*. It does not replace
`@notionhq/notion-mcp-server` for querying a task database.

**What Chat SDK genuinely gives you:** cards/buttons, modals, message history, streaming
markdown, multi-surface reach (Slack/Discord/Telegram for free), and an `ai` layer over the
Vercel AI SDK. The last one partly overlaps rocky-proxy — you'd be running two agent
abstractions unless you bypass Chat SDK's `ai` and use it purely as transport.

**Deployment tension:** the scaffold is webhook/serverless-first (Next.js route). An unofficial
WhatsApp Web session needs a long-lived process holding auth state, so the zaileys path forfeits
Chat SDK's default deployment story.

**Fair concession:** "from scratch" is largely correct regardless — there is no mature
WhatsApp+Claude bot to fork (§4), and this WhatsBot repo is a fork of someone else's marketing
bot carrying campaigns, A/B tests, contact scoring, and a widget you don't need. Building fresh
and lifting only the whatsapp-web.js glue is defensible. The disagreement is narrower than
scratch-vs-fork: it is *which WhatsApp layer*, and *whether Chat SDK's abstraction earns its
keep when its official WhatsApp adapter is unusable for your topology*.

## 9. FINAL STACK — one lib per job

All figures verified 2026-08-10 via `gh api` + npm registry.

| # | Job | Lib / service | Evidence |
|---|---|---|---|
| 1 | WhatsApp transport (join groups, send, receive) | **`zaileys`** v4.8.5 | ⭐66, 443 dl/wk, MIT, pushed 2026-08-09; wraps `baileys` 7.0.0-rc14 |
| 1b | Fallback if RC Baileys bites | `whatsapp-web.js` 1.34.6 | ⭐22,376, 102,042 dl/wk, Apache-2.0 |
| 2 | **Agent orchestration** | **`@rocky-proxy/sdk`** → `@anthropic-ai/claude-agent-sdk` ^0.3.177 | your own; `SessionOptions` has mcpServers/allowedTools/systemPrompt/agents/skills |
| 3 | Who's doing what / when | **`@notionhq/notion-mcp-server`** v2.5.1 | official Notion, ⭐4,584, 179,065 dl/wk, MIT |
| 4 | Social posting + post scheduling | **self-hosted Postiz** wired as **Postiz MCP** (HTTP `/mcp-oauth`) | ⭐34,453, AGPL-3.0, ~30 platforms, API ungated when `STRIPE_SECRET_KEY=""` |
| 5 | Durable reminders / deadline warnings | **`bullmq`** | ⭐9,269, 7,902,115 dl/wk, MIT, pushed 2026-08-10; Redis already comes with Postiz |
| 5b | Lightweight in-process tick (alt) | `croner` | ⭐2,582, 8,145,653 dl/wk, MIT, only 8 open issues |
| 6 | "remind us next Friday 5pm" → Date | **`chrono-node`** | ⭐5,265, 3,631,424 dl/wk, MIT |
| 7 | Timezone-correct scheduling (IST) | **`luxon`** | 36,802,716 dl/wk |
| 8 | Event scheduling | **Notion DB with a Date property**, via #3 | Google Calendar MCP landscape is weak — best calendar-specific is ⭐59, stale 2025-10-22 |
| 8b | If GCal is mandatory | `googleapis` in a small custom MCP tool | 10,013,010 dl/wk |
| 9 | Anya's own state (roles, session ids, audit) | **Postgres + `drizzle-orm`** | ⭐35,415, 18,171,638 dl/wk, Apache-2.0; Postgres already comes with Postiz |
| 10 | Per-sender permissions | **no lib** — `zaileys metadata().participants[].admin` + role table + per-role `SessionOptions` | `groups.mdx:120,130` |
| 11 | Anya personality | **no lib** — `SessionOptions.systemPrompt` | — |
| 12 | Logging | `pino` | ⭐18,119, 42,707,553 dl/wk; zaileys already depends on pino 10.3.1 |
| 13 | Config / tool-arg validation | `zod` | ⭐43,432, 253,960,390 dl/wk |
| 14 | Content coordination | Postiz templates + queues + `find-slot` **+** Notion editorial calendar | no extra lib |

**The load-bearing joint is verified.** `rocky-proxy/claude/src/options.ts:8-12` maps
`McpServerConfig` `type: 'http'` (and `'sse'`) with `url` **and `headers`** straight through to
`@anthropic-ai/claude-agent-sdk`'s `Options['mcpServers']`, applied at line 52-54. So Postiz MCP
over HTTP with an `Authorization` header and Notion MCP over stdio both drop in with no shim.

**Infra Postiz already brings you** (verified `.env.example`): `DATABASE_URL` Postgres 5432 and
`REDIS_URL` 6379. So BullMQ (Redis) and Drizzle (Postgres) add no new services.

**Explicitly NOT using:** `chat-adapter-zaileys` (⭐2, v0.2.3, 5 weeks old, vendor-flagged
experimental), Chat SDK core (no permissions layer; official WhatsApp adapter is Cloud API which
can't reach an existing GDG group), `@chat-adapter/notion` (comment threads, not a task DB),
`cron` (in-process only — reminders die on redeploy), a Google Calendar MCP (nothing maintained).

**Why BullMQ over `cron`:** the current repo's reminders live in memory (`src/crons/index.cron.ts`)
and every `CronJob` hardcodes `"Africa/Lome"`. A deadline warning that vanishes on redeploy is
worse than none. BullMQ delayed + repeatable jobs persist in Redis.

## 10. Self-hosted Postiz — it is NOT light (verified 2026-08-10)

Postiz's official `docker-compose.yaml` (both in-repo and `gitroomhq/postiz-docker-compose`,
⭐54, pushed 2026-07-30) declares **9 services**:

| Service | Image | Notes |
|---|---|---|
| `postiz` | `ghcr.io/gitroomhq/postiz-app:latest` | the app |
| `postiz-postgres` | `postgres:17-alpine` | → replaceable by **Neon** |
| `postiz-redis` | `redis:7.2` | → replaceable by **Upstash** |
| **`temporal`** | `temporalio/auto-setup:1.28.1` | **mandatory** |
| **`temporal-postgresql`** | `postgres:16` | a **second** Postgres |
| **`temporal-elasticsearch`** | `elasticsearch:7.17.27` | `-Xms256m -Xmx256m` |
| `temporal-admin-tools` | admin-tools | droppable |
| `temporal-ui` | `temporalio/ui:2.34.0` | droppable |
| `spotlight` | Sentry spotlight | droppable |

**Postiz switched from a Redis queue to Temporal.** `package.json` has **no BullMQ** — it has
`nestjs-temporal-core ^3.2.0`, plus `ioredis`/`redis`/`cache-manager-redis-store`/
`@nest-lab/throttler-storage-redis`. So Redis is **cache + rate-limit only**, no blocking
queue commands → **Upstash Redis is fine for Postiz.**

**Temporal is mandatory, not optional.** `libraries/nestjs-libraries/src/temporal/temporal.module.ts`
calls `TemporalModule.register(...)` unconditionally, defaulting to `localhost:7233`. No
disable flag exists.

**Escape hatches, in order of appeal:**
1. **Drop Elasticsearch.** Temporal officially ships `docker-compose-postgres.yml`
   (`temporalio/docker-compose`) with **no Elasticsearch** — just postgres + temporal + ui.
   ES only powers advanced visibility search. This is the single biggest RAM win.
2. **Temporal Cloud** — Postiz already supports `TEMPORAL_TLS`, `TEMPORAL_API_KEY`,
   `TEMPORAL_NAMESPACE`, so it's a config change. But Temporal Cloud has **no free production
   tier**; Essentials starts at **$100/month**. Disproportionate for a GDG bot.
3. **Skip Postiz.** For X + LinkedIn + Discord + Telegram, post directly from Anya. No Temporal,
   no ES, no Redis, one Node process.
4. **Mixpost** (`inovector/mixpost`, ⭐3,497, MIT) — `composer.json` requires PHP ^8.2, Laravel,
   and `laravel/horizon` (Redis queues). **No Temporal, no Elasticsearch** — but it adds a
   PHP/Laravel stack.

**Postiz's own docs state tested minimum: Ubuntu 24.04, 2 GB RAM, 2 vCPU.** That is the *tested*
floor for the full stack; with ES dropped and Postgres/Redis offloaded to Neon/Upstash, the VM
carries `postiz` + `temporal` only — roughly 1.5 GB, so a 2 GB VM is tight and 4 GB comfortable.
UNVERIFIED: actual RSS figures; I did not run it.

**Neon caveat (standard practice, not verified in Postiz source):** Prisma wants the *direct*
(non-pooled) Neon endpoint for `migrate deploy` and the *pooled* endpoint for runtime. Postiz
takes a single `DATABASE_URL`, so watch the first boot's migration step.

## 11. CORRECTION to §9 row 5 — BullMQ is wrong on Upstash

Upstash's own BullMQ docs warn: *"BullMQ accesses Redis regularly, even when there is no queue
activity. This can incur extra costs because Upstash charges per request,"* and recommend a
**Fixed** plan over Pay-As-You-Go. A 24/7-polling queue on per-request billing is a bad fit for
a community bot.

**Revised recommendation: `croner` + a `reminders` table in Neon.** Durability lives in the
Postgres rows, not the queue; the cron is just a per-minute scanner rebuilt on boot.

Also correcting myself: I earlier said the current repo's reminders "die on redeploy." Not
accurate — `ScheduledMessage` rows persist in Mongo and `checkScheduledMessages` re-scans on
boot, so that pattern **is** durable. Its real flaws are narrower: no recurrence field on
`ScheduledMessage`, `"Africa/Lome"` hardcoded in every `CronJob`, and no retry/backoff.

If Postiz is dropped (escape hatch 3), **Upstash isn't needed at all** — nothing else in the
stack wants Redis.

## 12. Personality — how, concretely

Lives in `SessionOptions.systemPrompt`, which accepts `string | { append: string }`
(`core/src/options.ts`). Use `{ append }` so the base agent prompt survives, or ship it as a
Skill (`SessionOptions.skills`).

**Two-layer prompt.** Layer 1 = operational contract (tool rules, output schema, "copy dates,
names, and IDs verbatim from tool results — never paraphrase them"). Layer 2 = voice. Keep
layer 2 SHORT; long persona prompts measurably erode instruction-following.

**Anya voice rules that survive contact with real output:** third-person self-reference
("Anya found three tasks"), short declarative sentences, occasional "heh", enthusiasm framed as
missions, mild confusion at jargon — then the correct answer anyway. Her mind-reading gag maps
cleanly onto tool use: "Anya peeked at the Notion doc."

**Hard rule: persona never touches data.** Tool result → deterministic formatter → persona wraps
only the surrounding prose. Otherwise deadlines get cutesified into ambiguity.

**WhatsApp formatting, not markdown.** `*bold*`, `_italic_`, `~strike~` — single asterisks. Note
this repo already gets it right in `recap.command.ts` (`*bold*`) and wrong in the admin recap
route (`**bold**`).

**Anti-invention guard.** Reuse the pattern already in `recap.command.ts`: "Only use names that
appear in the transcript — do not invent names." Extend it to dates and owners.

## 13. OAuth-connect + manage social accounts (verified 2026-08-10)

**The honest finding: no library does OAuth *and* posting for all four platforms** — except
Postiz/Mixpost, already evaluated in §10. Everything else splits into (a) token custody and
(b) the ~4 posting calls you write yourself.

| Candidate | ⭐ | License | Verdict |
|---|---|---|---|
| **`better-auth`** | 29,503 | MIT | ✅ **pick this** — in-process library, no extra service |
| `NangoHQ/nango` | 11,397 | **Elastic License 2.0** | ❌ needs its own Postgres+Redis+server — the weight you just cut |
| `ComposioHQ/composio` | 29,609 | MIT (SDK) | ❌ **hosted-only** — GDG's social tokens leave your infra |
| `pilcrowonpaper/arctic` | 1,717 | MIT | ❌ **DEPRECATED July 2026** (README; still 947k dl/wk — don't be fooled) |
| `next-auth` | 28,321 | ISC | ~ login-shaped; better-auth is the better fit for token custody |

**better-auth provider coverage** (`packages/core/src/social-providers/`, verified by listing):
`discord.ts` ✅, `linkedin.ts` ✅, `twitter.ts` ✅ (X), `reddit.ts`, `tiktok.ts`, `facebook.ts`,
`slack.ts`, `notion.ts`. **No `instagram.ts`** — but IG content publishing auth goes through
Facebook Login for Business anyway (consistent with §2's Instagram findings), so `facebook.ts`
is the correct path. `getAccessToken` exists (19 code matches) for retrieving stored tokens.

**Nango coverage for completeness** (`packages/providers/providers.yaml`): `discord:6535`,
`facebook:7823`, `instagram:11119`, `linkedin:12710`, `reddit:18367`, `twitter:23526`,
`youtube:25633`, `tiktok-*`. All four present — but it only holds/refreshes tokens and proxies
raw calls; you still write every posting request.

**What you write either way:** `POST /2/tweets` (X), `POST /rest/posts` (LinkedIn), IG
container-then-publish two-step, Discord webhook. Four calls. This is why option ① in §10
(drop Postiz) and this section are one plan, not two.

## 14. Agent framework for personality — don't add one

You already have Claude Agent SDK via rocky-proxy. A second agent runtime buys nothing:
`SessionOptions.systemPrompt` (`string | {append}`) and `SessionOptions.skills` already do
persona and response shaping.

Credible alternative *only if* you ever leave Claude Agent SDK: **`mastra-ai/mastra`** — ⭐27,066,
pushed 2026-08-10 (Postiz itself uses `@mastra/mcp`). Also `vercel/ai` ⭐26,108. Neither is
needed here.

**What actually solves "shape the response to the point": `promptfoo/promptfoo`** — ⭐24,093, MIT,
pushed 2026-08-09. It makes the persona a *testable contract* instead of prompt-tweaking by vibes.
Verified assertion types include:

- `not-regex` → fail if output contains `\*\*` (markdown bold instead of WhatsApp `*bold*`)
- `javascript` → word-count ceilings; assert every date in the reply appears in the tool result
- `llm-rubric` → grade "speaks of herself in third person, short sentences, no invented facts"
- `contains-all`, `similar`, `factuality`, `regex`, `cost`

This is the one new dependency worth adding for personality work.

## 15. Composio — accepted; what it actually buys (verified 2026-08-10)

User has prior SWE-intern context at Composio and accepts the hosted-token tradeoff. §13's
objection is withdrawn. Note that Composio's own docs push you to **bring your own OAuth app**
for production anyway (rate limits), so the OAuth apps stay the GDG's.

### Per-platform reality — read this before planning

| Platform | Composio posting? | Detail (from `docs/content/toolkits/faq/`) |
|---|---|---|
| **Notion** | ✅ **plus realtime triggers** | biggest win; caveat: actions attributed to "Composio" unless you create your own Notion integration |
| **LinkedIn** | ✅ yes | needs `w_member_social`; managed OAuth app is shared + rate-limited → own app for production. `w_member_social` + `r_organization_admin` cannot be combined |
| **X / Twitter** | ⚠️ tool exists, **no managed creds** | "Composio managed credentials no longer available for Twitter" — you create an X Developer account + custom auth config yourself |
| **Instagram** | ⚠️ gated | Business/Creator required; managed app lacks some Meta permissions; "an owned Meta app is the current unblock path for production usage" |
| **Discord** | ❌ **cannot post** | 28 tools, all read/admin/OAuth-management. Only a *read* trigger. **Use a plain Discord webhook** (5 lines, no OAuth) |

Composio removes token plumbing. It does **not** remove Meta/X app review — that wall stands
exactly where §2 found it.

### The three genuine wins

1. **One MCP URL into rocky-proxy.** `docs/content/docs/sessions-via-mcp.mdx`:
   ```ts
   const composio = new Composio();
   const session = await composio.create("gdg-chapter", { mcp: true });
   // → session.mcp.url, session.mcp.headers
   ```
   Feed straight into `SessionOptions.mcpServers` as
   `{ type: 'http', url: session.mcp.url, headers: session.mcp.headers }`.
   Already verified rocky-proxy maps `type`/`url`/`headers` through at
   `claude/src/options.ts:8-12`.

2. **Per-role tool scoping, server-side.** `toolkits: [...]` + `tools: { x: { enable: [...] } }` +
   `SESSION_PRESET_DIRECT_TOOLS` yields one MCP URL serving exactly the listed tools, with no
   search/meta tools in front. So the per-role capability layer becomes *config*, not the
   `allowedTools` bookkeeping planned in §5. Build one session per role; reuse via
   `composio.use(sessionId, { mcp: true })`.

3. **Notion realtime triggers.** `docs/content/docs/triggers.mdx` lists Notion as **Realtime**
   ("near-instant"), not polling. Events arrive at a project webhook URL **or locally via
   `subscribe()`** — the latter matters because Anya's VM holds a WhatsApp socket and would
   otherwise need a public inbound endpoint. Someone edits the task DB → Anya announces it.

Bonus: `docs/content/docs/claude-code-plugin.mdx` — `/plugin marketplace add ComposioHQ/composio-plugin-cc`
then `/plugin install composio@composio`. Useful for prototyping toolkits from the terminal
before wiring Anya.

### What drops out of the stack

- ❌ `better-auth` — Composio holds and refreshes tokens
- ❌ `@notionhq/notion-mcp-server` — Composio's Notion toolkit + triggers supersede it
- ❌ 3 of 4 hand-written posting adapters (Discord webhook remains, by choice not necessity)

### What stays

`croner` + Neon `reminders` table **still needed**: Composio triggers are **event**-based
(fire on change), not time-based. "Warn 3 days before the deadline" needs a clock. Realtime
Notion events and the cron are complementary, not redundant.

Also unchanged: `zaileys`, `@rocky-proxy/sdk`, `chrono-node`, `luxon`, `drizzle-orm`, `pino`,
`zod`, `promptfoo`.

## 16. Low-cost Composio alternatives (verified 2026-08-10)

| Option | ⭐ | License | Services to run | Cost | Verdict |
|---|---|---|---|---|---|
| **`n8n-io/n8n`** | 200,031 | Sustainable Use (fair-code) | **1 container + SQLite** | **$0** | ✅ **pick this** |
| `activepieces/activepieces` | 23,687 | **MIT** outside `packages/ee/` | 4 (app, worker, postgres+pgvector, redis) | $0 | ✅ better license, heavier |
| DIY: `better-auth` + 4 calls | 29,503 | MIT | **0** | **$0** | ✅ absolute floor |
| `Klavis-AI/klavis` | 5,786 | Apache-2.0 | self-host or hosted | — | ❌ **stale — pushed 2026-06-01** |
| `PipedreamHQ/pipedream` | 11,612 | NOASSERTION | 0 (hosted) | free tier: 100 credits, **3 connected accounts**; Connect **$99/mo** | ❌ too tight; also acquired by Workday with stated uncertainty for external users |
| `NangoHQ/nango` | 11,397 | Elastic License 2.0 | 3+ (own Postgres + Redis + server) | $0 self-host | ❌ heavier than n8n, does less |

### Why n8n wins on "easy and low cost"

- **One container.** `packages/@n8n/config/src/configs/database.config.ts:164` → `type: DbType = 'sqlite'`.
  No Postgres, no Redis required. Redis queue mode is opt-in for scaling you don't need.
  (Their newer `docker/get-n8n-compose.yml` adds sandbox + runner services — skip it; the bare
  `n8nio/n8n` image + a volume is the minimal path.)
- **It speaks MCP natively.** `packages/@n8n/nodes-langchain/nodes/mcp/McpTrigger/` — the **MCP Server
  Trigger** node exposes n8n workflows as MCP tools. Same wiring as Composio:
  `{ type: 'http', url, headers }` into `SessionOptions.mcpServers`, already verified mappable at
  `rocky-proxy/claude/src/options.ts:8-12`.
- **Node coverage** (verified by filename search): LinkedIn ✅, Twitter/X ✅, Discord ✅, Notion ✅,
  **Instagram ❌ (0 results)**.
- **Its Discord node actually posts** — `Discord.node.ts`: `group: ['output']`, "Sends data to
  Discord", v2. This is *better* than Composio, whose Discord toolkit has 28 tools and **cannot
  send messages** (§15).
- **License**: Sustainable Use — free for internal business use, self-hosted. `.ee.`-named files
  need an Enterprise licence; a GDG bot touches none of them.

### Honest regressions vs Composio

1. **Notion trigger polls, it isn't realtime.** `NotionTrigger.node.ts:90` → `polling: true`, uses
   `IPollFunctions`/`poll()`. Composio classifies Notion as Realtime. For a GDG group a ~1-minute
   poll is fine, but it is a downgrade.
2. **You wire each connection yourself** in the n8n UI (OAuth app per platform) instead of using
   Composio's managed credentials. Though per §15, Composio pushes you to bring your own OAuth app
   for production anyway — and has **no managed creds for X at all** — so the real delta is small.
3. **Instagram**: no native node. Use n8n's HTTP Request node + a Facebook Graph credential. Same
   app-review wall as §2 regardless.

### Activepieces as runner-up

Better license (MIT outside `packages/ee/`), advertises ~400 MCP servers, and has pieces for
`discord`, `linkedin`, `twitter`, `notion`, `mastodon`, `reddit`. But `docker-compose.yml` needs
**4 services** including `pgvector/pgvector:0.8.0-pg14` and `redis:7.0.7` — which puts Redis back
in the stack you just removed. Choose it over n8n only if the MIT licence matters to you more than
the footprint.

### Revised stack

Swap **Composio → self-hosted n8n**. Everything else from §15 holds, except:
- `better-auth` stays **dropped** (n8n holds the OAuth credentials)
- `@notionhq/notion-mcp-server` — now optional: either n8n's Notion node, or keep the official MCP
  server for Notion and use n8n only for social posting. Keeping both is reasonable, since the
  official Notion MCP server is richer for querying than an n8n node is.
- `croner` + Neon `reminders` table still required — n8n's Schedule Trigger could do it, but keeping
  time logic in Anya's own process avoids a second source of truth for deadlines.

VM then runs **two containers**: Anya (Node) + n8n. Managed: Neon. Still no Redis, no Temporal.

## 17. LinkedIn + X + Instagram only — the walls that matter (verified 2026-08-10)

Scope narrowed to these three. **The tool choice now matters far less than three platform
policies.** Discord's "n8n can post / Composio can't" advantage from §16 is now irrelevant.

### LinkedIn — two walls, neither fixable by tooling

**(a) Posting to the chapter *Page* needs the Community Management API**, a restricted product.
Per LinkedIn/Microsoft Learn + the developer product catalog: only available to **registered legal
organizations for commercial use cases**, explicitly **not to individuals**, and the application
requires legal organisation name, registered address, website, privacy policy, and a verified
business email — LinkedIn reviews the *company*, not just the app. A GDG chapter is usually not a
registered legal entity → expect rejection.
→ **Workaround:** post to a designated *personal* profile via `w_member_social` (the self-serve
"Share on LinkedIn" product). Also note from Composio's FAQ: `w_member_social` and
`r_organization_admin` **cannot be combined**.

**(b) Tokens expire every 60 days and you probably can't refresh programmatically.**
LinkedIn's official 3-legged OAuth doc: *"Currently, all access tokens are issued with a 60-day
lifespan"* and *"Programmatic refresh tokens are available for a limited set of partners."*
Non-partners must re-run the authorization flow — seamless only if the member is still logged into
linkedin.com **and** the current token hasn't yet expired. Plan for a **manual re-auth roughly every
60 days**. No tool removes this.

### X — a cost problem, not an approval problem

Verified against **docs.x.com/x-api/getting-started/pricing**:

| Item | Rate |
|---|---|
| Post created | **$0.015** |
| **Post containing a URL** | **$0.200** |
| Post read | $0.005 |
| Cap | 2,000,000 reads / billing cycle |

**No free tier** — pay-per-use with credits purchased upfront (replaced tiers Feb 2026; legacy
$200 Basic closed to new signups and auto-migrated from 2026-06-01). GDG posts almost always carry
an event/RSVP link → budget the **$0.20** rate: ~20 posts/month ≈ **$4/month**. Cheap, but needs a
card up front. Identical cost via n8n, Composio, or hand-rolled.

### Instagram — the long pole

- Business or Creator account + a linked Page.
- `instagram_business_basic` + `instagram_business_content_publish`, each via app review with
  screencasts; **Advanced Access** if publishing for accounts you don't own; **~2-4 weeks per
  submission**.
- **n8n has no Instagram node** (verified: 0 filename matches) → HTTP Request node + a Facebook
  Graph credential.
- Composio has a toolkit, but its own FAQ: the managed app lacks some Meta permissions and
  *"an owned Meta app is the current unblock path for production usage."*

### Tool verdict for exactly these three

All three need **your own OAuth app** regardless, so the managed-credential value of Composio
mostly evaporates. **Still n8n**, for three narrower reasons:
1. Native LinkedIn + X nodes (request shapes + token storage handled).
2. Credential storage for the Instagram HTTP Request calls.
3. MCP Server Trigger keeps the Anya wiring identical to §16.

DIY (`better-auth` + 3 endpoints) is now genuinely competitive — three calls, zero extra
containers. Pick n8n if you want a UI other GDG organisers can look at; pick DIY if you want
nothing else running.

### Suggested sequencing

1. **Start the Meta/Instagram app review immediately** — 2-4 weeks, longest lead time.
2. **X** — buy credits, works same day.
3. **LinkedIn** — personal profile via `w_member_social` first; only chase Community Management API
   if a registered legal entity can sponsor the application.

## 18. Social API aggregators — the cheapest route (verified 2026-08-10)

These services hold OAuth connections for you; the good ones hold the **platform approvals** too,
which is what makes them the right answer to §17's walls. Figures below come from vendors' own
pricing pages / `llms-full.txt`, **not** the competitor-comparison blogs (upload-post, woopsocial
and blotato all publish "alternatives" posts promoting themselves — treat those as ads).

| Service | Free tier | Cheapest paid | Notes |
|---|---|---|---|
| **Upload-Post** | ✅ **$0** — 2 profiles, **10 posts/mo**, incl. Instagram + LinkedIn + X (excludes TikTok) | **$24/mo** ($16 annual) — 5 profiles, **unlimited** posts | 22+ platforms; Professional $50 (25 profiles) |
| Ayrshare | ❌ 28-day trial only | **$149/mo** (1 profile) | 1 "profile" = all its networks; Launch $299 (10) |
| bundle.social | capped free plan | ~$100/mo at 50 accounts / 5k posts | |
| Zernio (ex-Late) | free up to 2 accounts | usage-based, graduated | rebranded 2026 |

**"Profile" = a workspace, not one account.** Upload-Post docs: a profile "aggregates multiple
connected social accounts… One profile can connect Instagram, LinkedIn, X … simultaneously." So
the **free tier's 2 profiles is not a 2-platform limit** — a GDG chapter is one profile. The binding
free-tier constraint is **10 posts/month**, which may genuinely suffice (typical chapter: 4-8/mo).

**X economics pass through, and they matter.** Upload-Post "strips URLs from X posts so they bill at
X's lower per-post rate" ($0.015 vs $0.200); an optional **link add-on is $19/mo for up to 50
link-posts**. But doing X yourself is 20 × $0.20 = **$4/mo** (§17). **So the add-on is worse than DIY
at GDG volume.**

### Recommended split — lowest total cost

- **Instagram + LinkedIn → Upload-Post** (this is where the approval pain lives)
- **X → DIY**, direct to the X API: ~$4/mo, no approval gate, one endpoint
- **Total: $0-24/mo + ~$4/mo of X credits**

Side effect: if Upload-Post covers IG + LinkedIn, **n8n is no longer needed**. It's a plain REST
API — Anya calls it via one small tool. VM returns to a single Node process.

### ⚠️ Two things to confirm with the vendor before committing

Both are decision-critical and I could **not** resolve them from public docs:

1. **Does Upload-Post use its own approved Meta/LinkedIn apps?** Its marketing `llms-full.txt` says
   "no Meta developer app or app review needed" and "no TikTok developer app or audited-client
   review needed" — but `docs.upload-post.com` never confirms this for Instagram/LinkedIn/X, and
   mentions custom credentials only for YouTube ("profiles configured with custom YouTube
   credentials authorize against their own Google client"). **This is the entire value proposition
   — get it in writing.**
2. **Can it post to a personal LinkedIn profile, or only company Pages?** Docs say organization
   pages only — but that wording sits in the **analytics** section ("LinkedIn analytics are
   available only for organization/company pages you administer — personal profiles are not
   supported, because LinkedIn's API does not expose member-level analytics"), so it may not govern
   posting. Matters because §17 says a GDG chapter likely can't self-serve Page access.

These two interact: **if Upload-Post holds an approved Community Management app, §17's LinkedIn Page
wall disappears too.** Ask question 1 first.

### Tradeoff to accept

An aggregator is a single point of failure and a ToS dependency: your posting stops if they go
down, change pricing, or lose their platform approval. Mitigate by keeping the X path direct
(already recommended) so at least one channel is yours end-to-end.

## 19. Event insights / social listening — what is actually possible (verified 2026-08-10)

The ask ("who tagged us, who talked about us, who just posted something else, positive vs negative")
splits into **two different capabilities**, and only one is cheap.

- **A. Own-post analytics** — reach, impressions, likes, comments, saves, demographics.
- **B. Social listening** — discovering *other people's* posts that mention/tag you, plus hashtag
  sweeps to find event chatter that never tagged you.

**Upload-Post does A, not B.** Verified from its docs: `GET /api/analytics/{profile_username}`
(profile-level: followers, reach, views, impressions, likes, comments, shares, saves, demographics
across IG/LinkedIn/X/+7 more) and `GET /api/uploadposts/post-analytics/{request_id}` (per-post).
Comment management exists ("list, create, and delete comments on your posts", DM each new commenter)
— but there are **no endpoints for discovering mentions by others, hashtag/keyword tracking, or
competitor monitoring.** It is a publishing + audience-analytics tool, not a listening platform.

### Per-platform reality for B

| Platform | Mentions/tags of us | Hashtag / "talked about something else" | Cost |
|---|---|---|---|
| **X** | ✅ `GET /2/users/:id/mentions` | ✅ recent search | **$0.005 per resource read**, 2M reads/cycle cap |
| **Instagram** | ✅ `GET /{ig-user-id}/tags` (tagged) + `GET /{ig-user-id}/mentioned_media` (@-mentioned) | ⚠️ Hashtag Search — needs the **Instagram Public Content Access** feature (another Meta review); **max 30 unique hashtags per rolling 7 days**, 50 results/page, 200 req/hr per user token | own Meta app |
| **LinkedIn** | ⚠️ own Company Page mentions only, needs Community Management access | ❌ **impossible** — no public keyword or hashtag search API; scraping breaches the User Agreement | — |

**Consequence: X becomes the most valuable platform for insight**, precisely because it has no
approval gate and reads are metered cheaply. Instagram is second but needs a *second* Meta review
(Public Content Access — whose stated allowed use is literally "discover content associated with your
hashtag campaigns, understand public sentiment around your brand"). **LinkedIn: accept own-post
metrics only and set that expectation with the boss up front.**

Note this partially walks back §18's "no Meta app needed" benefit — Upload-Post still covers
Instagram *posting* without your own app, but **reading** tags/mentions/hashtags needs your own Meta
app. Posting and listening are separate credentials paths.

### Tactic that makes the question answerable at all

**Mandate one event hashtag** (e.g. `#GDGBlrDevFest26`). It is the only reliable join key across
platforms, it fits inside IG's 30-hashtags/7-days budget, and it's what turns "who posted about the
event but didn't tag us" from impossible into a single query. Without it, that metric doesn't exist.

### Sentiment / classification

No library. Feed mention text to Claude with a zod-validated structured output —
`{ sentiment, topic, mentions_us, is_about_event }`. Cheaper and better than any sentiment package,
and it's already in the stack.

## 20. Proactive behaviour — architecture, not a library

**Core principle: the decision to speak is deterministic code; the model only writes the words.**
If Claude decides when to talk, it either spams the group or goes silent. Intent comes from rules.

**Rule registry** (a Neon table). Each rule: `id`, trigger (schedule or threshold), a human-readable
`reason`, `cooldown`, and a `dedupe_key`. Anya speaks only when a rule fires, and the message always
carries its reason.

| Rule | Trigger |
|---|---|
| `post_event_report` | T+24h after event end — always fires |
| `early_buzz` | T+2h after start, if mention volume ≥ threshold |
| `task_overdue` | Notion task past due, no owner activity |
| `owner_missing` | task within 3 days of due with no assignee |
| `engagement_anomaly` | event post reach < 50% of rolling median of last 5 events |
| `mention_spike` | mentions in last hour > 3× baseline |
| `negative_cluster` | ≥3 negative-sentiment mentions in 24h |
| `token_expiring` | LinkedIn token <7 days from its 60-day expiry (§17) |

**Event lifecycle** in the same DB: phases T-7d → T-1d → live → T+2h → T+24h → T+7d, each with its
own checkpoints. This is what makes reports feel intentional rather than random.

**Speak gate** — non-negotiable, or the group mutes her: max ~3 proactive messages/day, per-rule
cooldown, and dedupe on `(rule_id, entity_id, day)` so a finding never repeats.

**Baselines**: rolling median / stddev over prior events in plain SQL. No stats library.

Everything here runs on the `croner` + Neon + `zod` already in the stack. `promptfoo` gets *more*
valuable now — assert that a generated recap contains no number absent from its input data.

## 21. Third-party data APIs for listening (verified 2026-08-10)

This **upgrades §19**: LinkedIn listening is impossible via the *official* API, but feasible
unofficially. All three platforms become cheap.

| Platform | Service | Verified price | vs official |
|---|---|---|---|
| **X** | **twitterapi.io** | **$0.15 / 1,000 tweets**, $0.18 / 1,000 profiles; $0.10 signup credit, no subscription; 75+ endpoints; self-described "independent third-party… not affiliated with X Corp" | official $0.005/read = $5.00/1,000 → **~33× cheaper** |
| **Instagram** | **HikerAPI** | **$0.0006 per successful request** (~$0.60/1,000); prepaid, **no monthly fee**, 100 free requests, only successful requests charged, funds never expire; 147+ endpoints incl. hashtag top/recent | removes both the Public Content Access review **and** the 30-hashtags/7-days cap |
| **LinkedIn** | **Apify `apimaestro/linkedin-posts-search-scraper-no-cookies`** | **$5.00 / 1,000 results**, pay-per-event (charged only for delivered results); **no LinkedIn account or cookies required**; keyword + date + company/industry filters; returns post text, author, reactions, comments; 11,103 users, 4.33/5, 100% successful runs | official: **no public post-search API exists at all** |

**Apify free tier**: **$5/month** in credits, no card → ~1,000 LinkedIn post results/month free.
Cheapest paid is **Starter $29/mo**. Caveat: the free plan gives only "trial only" access to
*rented* Actors — pay-per-event Actors like the one above work on free credits.

**Total listening cost at GDG scale: ~$1-3/month.** Effectively free.

### The risk, stated properly — the Proxycurl precedent

LinkedIn/Microsoft sued Nubela (**Proxycurl**, the #1 LinkedIn data API, **$10M ARR**) on
**2025-01-24** in N.D. Cal. Rather than fight Microsoft as a bootstrapped company, Proxycurl
**settled and shut down on 2025-07-04**, and the settlement required **deleting collected LinkedIn
data**. The market leader was erased in under six months.

**The legal distinction that matters:** LinkedIn's complaint alleged Proxycurl ran *"hundreds of
thousands of fake accounts."* That is impersonation, not merely reading public pages — which is why
**"no cookies / no login" actors sit in a materially better position** than cookie-based ones, and
why you must **never hand a scraper your own LinkedIn session**.

### Risk asymmetry — the design rule

- **Reading public data through a third party = vendor risk.** If the vendor dies you lose a
  *feature*. Your GDG accounts are untouched.
- **Handing over session cookies = your account risk.** Never. Both services chosen above avoid it.
- **Therefore: third-party for READING only; keep POSTING on official APIs** (Upload-Post + X
  official). A vendor shutdown then costs you analytics, never your ability to publish.

These do breach platform ToS for automated collection. Practical exposure for a small community
group reading public event chatter is low but non-zero — that's the user's call, made with the
Proxycurl precedent in view.

### Engineer for vendor death (assume it happens)

> **2026-08-14:** this recommendation was superseded before being built. No `ListeningProvider`
> port or local mention cache was ever implemented — `AGENTS.md`'s note explains why (live
> per-need lookups through a real Pipedream connection instead). The underlying vendor-mortality
> risk this section documents is still real and still worth knowing; the specific mitigation
> below just isn't the one in place.

1. One `ListeningProvider` interface, three swappable adapters.
2. **Cache every mention row in Neon.** Historical analytics then survive any vendor shutdown —
   this is the single most important mitigation.
3. Listening failures are **non-fatal**: Anya reports "insight unavailable for X" rather than
   failing the whole recap.
4. Keep the official X read path (§19) as a fallback — 33× costlier but never disappears.

## 22. Dropping Apify + the "who did they tag instead of us" problem (verified 2026-08-10)

### ScrapeCreators replaces Apify, cheaper and with the right endpoints

`scrapecreators.com` — verified from its own site and docs:

| | |
|---|---|
| Free | **100 credits**, no card |
| Freelance | **$47 → 25,000 credits = $1.88 / 1,000** |
| Business | $497 → 500,000 credits = $0.99 / 1,000 |
| Credits | **never expire**; **cached results cost 0 credits** |
| Coverage | 36+ APIs; LinkedIn 6 endpoints, Instagram 23 |

**The endpoints that matter, confirmed in docs:**
- LinkedIn: **Search Posts** (keyword) ✓, Company Posts, Person's Profile, Company Page, Post,
  Post Transcript
- Instagram: **Search Hashtag Posts** ✓, **User Tagged Posts** ✓

So **one vendor covers Instagram *and* LinkedIn** at $1.88/1,000 vs Apify's $5.00/1,000 — and
without Apify's compute-unit billing, which makes costs unpredictable. Downside: the smallest paid
tier is a **$47 upfront purchase** (credits never expire, so it's a one-time spend, not a
subscription). Apify's $5/mo free credits are a gentler start; ScrapeCreators is cheaper past ~2,600
results.

**Revised listening stack:** X → **twitterapi.io** ($0.15/1,000). Instagram + LinkedIn →
**ScrapeCreators** ($1.88/1,000, one key). Optional: **HikerAPI** for Instagram only if squeezing
cost ($0.60/1,000). **Drop Apify.**
At ~2,000 posts analysed/month that's roughly **$2/month**.

### The key realisation: "they tagged someone else, not us" is NOT an API feature

No vendor at any price sells a "who got tagged instead of you" endpoint. It is **post-processing on
raw post text**, and every post-search endpoint above returns that text. So Apify was never the
limitation — the missing piece was the analysis layer, which is exactly what Anya is for.

Pipeline:
1. Search the **event hashtag** on each platform → N posts with text + author.
2. Extract every `@handle` from each post (regex for the obvious ones, Claude for edge cases:
   plain-text names, misspelled handles, logos in captions).
3. Aggregate the distribution.
4. Set-difference against your own handles.

**The metrics a social media manager would actually report — all derivable from the above:**

| Metric | Derivation |
|---|---|
| Total posts using the event hashtag | count |
| % that tagged us | contains our handle |
| **% that tagged someone else but NOT us — and *who*** | ranked list of handles present when ours is absent ← *the metric they asked for* |
| Top co-mentioned accounts (venue, sponsors, speakers) | handle frequency |
| Posts with no tags at all | zero handles extracted |
| Sentiment split | Claude, zod-structured |
| Reach proxy | sum of author follower counts where returned |
| **New attendees vs repeat** | diff author set against previous events — **only possible with the Neon cache** |

That last row is the strongest argument for §21's rule: **cache every mention row in Neon.** The
co-tag graph and the repeat-attendee metric both compound across events, and neither is
reconstructible after the fact if a vendor disappears.

### Posting side — user's decision, and it's the right one

Confirmed direction: **real accounts connected through legal/official vendors** (Upload-Post +
official X API) so the GDG accounts can never be suspended for automation.

**The rule this creates — keep the two sides in separate failure domains:**
- **Write path**: official OAuth, real accounts, Upload-Post + X official. Never touched by scrapers.
- **Read path**: third-party, read-only, **no account credentials ever handed over** (twitterapi.io
  and ScrapeCreators both work without your login).

A vendor shutdown then costs analytics only; a ToS complaint on the read side cannot reach the
accounts that publish. This is the correct architecture and the Proxycurl precedent (§21) is why.

Still open from §18: **ask Upload-Post whether it supplies its own approved Meta/LinkedIn apps** —
that determines whether any Meta review remains on the critical path.

## 23. Self-hosted / open-source data access (verified 2026-08-10)

| Tool | ⭐ | Last push | Licence | Auth model | Verdict |
|---|---|---|---|---|---|
| `vladkens/twscrape` (X) | 2,666 | 2026-08-07 | MIT | **"runs on your own account pool"** + per-account proxies | works — but *you* operate the account pool |
| `JustAnotherArchivist/snscrape` (X) | 5,438 | **2023-11-15** | GPL-3.0 | guest access | **dead** — X closed guest access |
| `twintproject/twint` (X) | 16,395 | 2023-02-23 | MIT | guest | **ARCHIVED** |
| `zedeus/nitter` (X) | 13,420 | 2026-07-11 | AGPL-3.0 | guest tokens | maintained, but public instances mostly dead; self-hosting is fragile |
| `instaloader/instaloader` (IG) | 13,089 | 2026-07-26 | MIT | anonymous for public data; login for more | **best-behaved of the bunch** |
| `subzeroid/instagrapi` (IG) | 6,622 | 2026-08-07 | NOASSERTION | **real IG account** (private API) | high ban risk to that account |
| LinkedIn OSS | — | — | — | needs your `li_at` session cookie | worst risk — this is the shape Proxycurl died for |
| **`apify/crawlee`** | **25,328** | **2026-08-10** | **Apache-2.0** | you build it | **Apify's own OSS engine — self-host free** |

### The crux: self-hosting inverts the risk the user just chose to avoid

twscrape's own README: *"It runs on **your own account pool**, keeps sessions in SQLite, rotates
accounts when an endpoint is rate-limited"* — with per-account proxies, cookie-based setup, and a
residential-proxy vendor advertised in the readme. Operating an account pool is **exactly** what
LinkedIn sued Proxycurl over ("hundreds of thousands of fake accounts", §21).

**So what twitterapi.io / ScrapeCreators actually sell is not data access — it's risk absorption plus
an anti-bot arms race you don't have to fight.** They run the account pools and eat the bans. At
~$2/month (§22) that is far cheaper than self-hosting once you count residential proxies alone
(commonly $3-15/GB), never mind maintenance time.

`crawlee` is the honest answer to "Apify is too costly": Apache-2.0, self-host the same engine for
free. But you then own the proxy rotation, the fingerprinting, and the account pool.

### The genuinely open sources — zero gray zone

1. **Bluesky / AT Protocol.** Verified: **no paid tier and no per-call fee**; the firehose
   (`com.atproto.sync.subscribeRepos`) requires **no authentication**; HTTP API limited to 3,000
   requests / 5 min per IP. `app.bsky.feed.searchPosts` serves public data like other appView
   endpoints. Fully legitimate, free, self-hostable consumer.
2. **Mastodon / fediverse.** Public timelines + hashtag search per instance, open API.
3. **Your own WhatsApp group.** First-party — Anya already sees every message natively.
4. **Event platforms** (Meetup, Luma). First-party RSVP/attendance data, official APIs — arguably
   *better* signal than social mentions for "who came, who dropped".

### Recommendation

Keep the paid read vendors (~$2/mo), **add Bluesky for free**, and **do not self-host scrapers** —
it moves the ban risk from a vendor onto GDG-linked accounts, which is the opposite of the write/read
separation established in §22. If experimenting anyway, `instaloader` is the safest starting point
because it can read public data anonymously.

## 24. Total monthly cost with a Hetzner VM (verified 2026-08-10)

### Hetzner — verified from Hetzner's own price-adjustment doc (effective 15 June 2026)

| Plan | vCPU | RAM | NVMe | Price/mo |
|---|---|---|---|---|
| **CX23** (x86) | 2 | 4 GB | 40 GB | **€5.49** |
| CAX11 (ARM) | 2 | 4 GB | 40 GB | €5.99 |

Prices **exclude VAT and exclude IPv4** (IPv4 commonly ~€0.50/mo — secondary source, not verified
in Hetzner's doc). Cost-optimized locations: **EU-Central (FSN, NBG) and Helsinki (HEL) only — no
Asia region**, so expect ~150 ms extra latency from Bengaluru. Irrelevant for a chat bot.

**Pick CX23 (x86), not CAX11.** It's €0.50 *cheaper* and avoids ARM native-module surprises. 4 GB is
comfortable because zaileys is a WebSocket client — no Chromium (that was the whatsapp-web.js path).

### Claude API — verified from platform.claude.com/docs/en/about-claude/pricing

| Model | Input | Cache read | Output |
|---|---|---|---|
| Haiku 4.5 | $1/MTok | $0.10 | $5/MTok |
| Sonnet 5 (intro, through 2026-08-31) | $2/MTok | $0.20 | $10/MTok |
| Sonnet 5 (from 2026-09-01) | $3/MTok | $0.30 | $15/MTok |
| Opus 5 | $5/MTok | $0.50 | $25/MTok |

Cache read = 0.1× base input. 5-min cache write = 1.25×, 1-hour = 2×. **Batch API = 50% off.**

**Modelled workload** (900 mention-triggered replies/mo on Sonnet 5 with caching; 2,000 mention
classifications on Haiku 4.5; 4 post-event recaps; ~30 proactive messages):

| Line | Cost |
|---|---|
| Conversational replies (cache reads + fresh input + output + cache writes) | ~$14.60 |
| Classification, Haiku 4.5 (halves again via Batch API) | ~$1.10-2.20 |
| Post-event recaps | ~$0.40 |
| Proactive messages | ~$0.50 |
| **Claude total** | **~$17-20** |

Note Sonnet 5 intro pricing ends **2026-08-31**; from September the same workload is ~1.5×, so
**~$25-30**.

### Full monthly total

| Item | Monthly |
|---|---|
| Hetzner CX23 + IPv4 | €5.99 ≈ **$7** |
| Neon Postgres | **$0** (free tier; mention cache is tiny) |
| **Claude API** | **$17-30** ← dominates everything |
| Upload-Post (IG + LinkedIn posting) | **$0** free tier (10 posts/mo) — or $24 Basic |
| X official API (~20 link-posts @ $0.20) | ~**$4** |
| twitterapi.io (X listening) | ~**$0.20** |
| ScrapeCreators (IG + LinkedIn listening) | ~**$1.88** amortised |
| Bluesky, Mastodon, Notion MCP, all libraries | **$0** |
| **TOTAL** | **≈ $30-43/mo** (≈ $54-67 if Upload-Post Basic is needed) |

One-time: **$47** ScrapeCreators credits (25,000, never expire → ~2 years of runway at GDG volume).

### The headline: Claude is ~70% of the bill

The VM is $7. All social APIs together are under $7. **Claude is $17-30 and scales with chat volume.**
Cost levers, in order of impact:

1. **The mention/prefix trigger gate is a cost control, not just etiquette.** Without it, every group
   message spawns a session and the bill can 5× overnight. This is the single biggest lever.
2. **Prompt caching** — already assumed above; without it, conversational cost roughly triples.
3. **Haiku 4.5 for classification, Sonnet 5 for conversation.** Never Opus for routine chat.
4. **Batch API (50% off) for post-event analysis** — recaps aren't time-sensitive, so batch them.
5. Cap proactive messages (the ~3/day gate from §20 doubles as a budget cap).

Note: the Claude Agent SDK also supports subscription (Claude Code OAuth) auth for interactive
development. For an always-on bot serving a community, **API billing is the appropriate path** —
budget accordingly rather than assuming a flat subscription covers it.

## 25. ⛔ The DigitalOcean student credit is GONE (verified 2026-08-10)

**DigitalOcean left the GitHub Student Developer Pack and retired the $200 credit on 2026-08-01.**
Last day to redeem was 2026-07-31, and the expiry was **retroactive** — credits already granted to
students earlier in 2026 were removed on that date rather than running their old 12 months. Confirmed
by absence too: DigitalOcean **no longer appears** in the current `education.github.com/pack` listing.

That was nine days ago. The plan doesn't work.

### What IS in the pack today (verified from education.github.com/pack)

| Offer | Value | Fit for Anya |
|---|---|---|
| **Heroku** | **$13/mo for 24 months** ($312) | largest credit, but **poor fit** — dynos cycle ~daily and the filesystem is ephemeral, so WhatsApp auth state must live in Postgres and reconnects become routine |
| **Azure for Students** | **$100** + 25+ free services | decent — a B1s (1 vCPU/1 GB) at ~$8-9/mo ≈ 11 months; Central/South India regions exist |
| MongoDB Atlas | $50 credits | not needed (using Neon) |
| Appwrite / LocalStack | free tiers | not relevant |

### VM options, ranked

| Option | Specs | Price | Region | Verdict |
|---|---|---|---|---|
| **Hetzner CX23** | 2 vCPU, **4 GB**, 40 GB | **€5.49** (~$6.40) | EU only (FSN/NBG/HEL) | ✅ **best value — 2× the RAM at half DO's price** |
| DigitalOcean Basic | 1 vCPU, 2 GB, 50 GB | **$12** | ✅ **Bangalore (BLR1)** | good if India region matters; cap session concurrency |
| DigitalOcean Basic | 1 vCPU, 1 GB, 25 GB | $6 | Bangalore | too tight — Agent SDK subprocesses |
| DigitalOcean Basic | 2 vCPU, 2 GB, 60 GB | $18 | Bangalore | overpriced vs Hetzner |
| **Oracle Always Free** | **2 OCPU ARM, 12 GB** | **$0** | India regions exist | ⚠️ free but see below |

DO's `$4` tier (512 MB) is unusable. Bangalore **is** available on DO — that's DO's only real edge here.

### Oracle Always Free — tempting, but read this

Oracle **silently halved** the Always Free Ampere A1 allowance from **4 OCPU / 24 GB → 2 OCPU / 12 GB
on 2026-06-15**, with no blog post or customer notification; users found out when instances were shut
down. Instances above the new limit are being **terminated from 2026-08-18** (eight days from now).
ARM quota in popular regions (India included) is frequently exhausted ("out of host capacity").

2 OCPU / 12 GB free is still 3× what Anya needs. But silent limit cuts plus terminations is exactly
the governance you don't want under a bot the chapter depends on. **Use it for staging/dev, not
production.**

### Recommendation

**Hetzner CX23 at €5.49.** Paying ~$6.40/mo for predictability on a $30-43/mo stack is the right
trade — the VM is under 20% of the bill and Claude dominates it (§24). If the Bangalore region
genuinely matters (data locality, latency optics for the chapter), **DO at $12** is the sane pick and
adds ~$6/mo to the total. Neither changes the headline number much.

## 26. Minimum cost with Claude paid by the company (verified 2026-08-10)

Claude removed from the user's budget (company account; Haiku for small tasks, Sonnet for main).
Remaining bill:

| Item | Monthly |
|---|---|
| VM | $1.50 - $6.40 |
| Neon Postgres | $0 free tier |
| Upload-Post | $0 free tier (10 posts/mo) |
| X official API (posting) | $0.30 - $4 ← see lever below |
| twitterapi.io (X listening) | ~$0.20 |
| Instagram listening | $0 - $0.60 |
| LinkedIn listening | **$0** ← see lever below |
| **Total** | **≈ $2.50 - $12/mo** |

### Lever 1 — X link pricing is the biggest non-VM cost

X charges **$0.015/post but $0.200/post containing a URL** (§17, verified on docs.x.com). 20 link-posts
= $4.00; 20 link-free posts = **$0.30**. Put "link in bio" (or a pinned post) and update the bio
instead of embedding the URL. **Saves ~$3.70/mo — more than a RackNerd VM costs.** Note this is
exactly what Upload-Post does automatically by stripping URLs.

### Lever 2 — LinkedIn listening can be $0 on Apify's free credits

Apify's free plan gives **$5/month in credits**, and `apimaestro/linkedin-posts-search-scraper-no-cookies`
is **$5.00 / 1,000 results pay-per-event** (§21). That is **~1,000 LinkedIn post results per month for
free** — likely more than a GDG chapter needs. So the §22 conclusion needs a caveat: ScrapeCreators is
cheaper *per result*, but its floor is a **$47 upfront purchase**. On free credits alone, Apify wins at
GDG volume. Buy ScrapeCreators only after outgrowing $5/mo of usage.

Same logic for Instagram: **HikerAPI has no minimum purchase** ($0.0006/successful request, 100 free
requests, funds never expire), which is friendlier than a $47 floor.

### Lever 3 — VM options at the low end

| Option | Specs | Price | Region | Verified? |
|---|---|---|---|---|
| **RackNerd annual KVM** | 2 GB, 2 vCPU, 40 GB | **~$17.98/yr ≈ $1.50/mo** | **US only** | ⚠️ affiliate-blog figure; my.racknerd.com returned 403 — confirm on their site |
| **Hetzner CX23** | **4 GB**, 2 vCPU, 40 GB | **€5.49/mo** | EU only | ✅ Hetzner's own docs |
| Netcup | 2 GB, 2 vCore, 64 GB | from €3.35/mo | EU | ⚠️ secondary source |
| DO Basic | 2 GB, 1 vCPU, 50 GB | $12/mo | ✅ Bangalore | ✅ DO's own page |
| Oracle Always Free | 12 GB, 2 ARM cores | $0 | India regions | ✅ but see §25 governance warning |

**The VM is the irreducible floor: WhatsApp Web needs a persistent socket, so nothing here can be
serverless.** That is the one architectural cost that cannot be optimised away.

### Cheapest viable config

RackNerd/Netcup VM + link-free X posts + Apify free credits + HikerAPI + Upload-Post free + Neon free
→ **≈ $2.50-4/month.** Recommended config (Hetzner for predictability, some X link-posts)
→ **≈ $8-12/month.**

### One governance note

Group members' WhatsApp messages would flow through the **company's** Anthropic account. Worth
confirming that's acceptable for a community project — both for cost allocation and because community
members' messages become data processed under a corporate account.

## 27. Why Meta approval is (probably) NOT on our critical path — resolving §18 (2026-08-10)

There are two models an aggregator can use, and they have opposite consequences:

| Model | Whose Meta app | Who does app review |
|---|---|---|
| **A — shared app** | the vendor's, already approved | **nobody on your side** |
| **B — bring your own** | yours | you, 2-4 weeks per submission |

Ayrshare (X keyword search) and Composio (X toolkit) are partly Model B — verified in §15, §18.

**Upload-Post looks like Model A.** Three pieces of evidence:
1. Marketing `llms-full.txt`: *"no Meta developer app or app review needed"* and *"no TikTok
   developer app or audited-client review needed"*.
2. Its docs describe the connect flow as: backend `/generate-jwt` → `POST
   /api/uploadposts/oauth/{platform}/start` → platform consent screen → **"Upload-Post completes
   the token exchange server-side"** → callback with `?connect_status=success`. A customer-owned
   OAuth client is never introduced anywhere in that flow.
3. The docs document a **custom-credentials option for YouTube only** ("profiles configured with
   custom YouTube credentials authorize against their own Google client"). The documented
   exception implies a shared app is the default for the other platforms.

Still **inference from documented behaviour plus marketing copy**, not an explicit statement.
Confirm by email before depending on it.

### The two Meta paths were always separate — and both are now bypassed

This is why "Meta review" kept reappearing even after Upload-Post was chosen:

| Path | Official requirement | Our route | Review needed? |
|---|---|---|---|
| **Posting** to Instagram | `instagram_business_basic` + `instagram_business_content_publish`, app review with screencasts, Advanced Access for accounts you don't own (§2) | Upload-Post's app | **No** (Model A) |
| **Reading** IG tags / mentions / hashtags | own Meta app + **Instagram Public Content Access** review; 30 unique hashtags per rolling 7 days; 200 req/hr (§19) | **HikerAPI** (§21) | **No** |

So with the chosen stack there is **no Meta developer account, no Meta app, and no Meta review
anywhere in the system.** X needs no approval at all (prepaid credits, §17). That leaves LinkedIn
as the only platform with an open question.

### A useful deduction about LinkedIn

Upload-Post's docs describe LinkedIn support as **organization/company Pages** ("Organization
(company page) posts"; "analytics available only for organization/company pages you administer —
personal profiles are not supported"). But posting to a LinkedIn Page requires
`w_organization_social` via the **Community Management API**, which is restricted to *registered
legal organizations* and **not available to individuals** (§17).

**Therefore: if Upload-Post's LinkedIn Page posting works for its customers at all, Upload-Post
must already hold an approved Community Management app.** If so, the GDG chapter can post to its
LinkedIn Page through them **without becoming a registered legal entity** — which dissolves the
§17 LinkedIn wall entirely.

This is inference, and it is the single highest-value thing to confirm. Ask Upload-Post support:

> 1. For Instagram and LinkedIn, does posting use Upload-Post's own approved Meta/LinkedIn apps,
>    or must we register our own developer apps?
> 2. Can we post to a LinkedIn **company Page** we administer without holding our own Community
>    Management API access?
> 3. Is posting to a **personal** LinkedIn profile supported, or Pages only?

### The one requirement nobody can delegate

The chapter's Instagram **must be a Business or Creator account** — Upload-Post's docs state the
end user's Instagram "must be a Business or Creator account". That is a free switch in Instagram
settings, not an approval process.

## 28. Integration brokers vs per-app MCP — and what OpenClaw actually does (verified 2026-08-13)

Prompted by the question "should we use one provider for all apps instead of per-app MCPs, like
OpenClaw does with Pipedream?". **The premise is wrong**, and checking it produced a better answer
than confirming it would have.

### 28.1 OpenClaw does not use Pipedream

Three independent checks, all negative:

- `docs.openclaw.ai/sitemap.xml` lists **15,685 URLs; zero match "pipedream"**.
- GitHub code search: `pipedream repo:openclaw/openclaw` → **0 hits**; `pipedream org:openclaw` → 0.
  (`mcporter` → 14.) *Caveat: GitHub's code index can be incomplete; the sitemap is the stronger
  evidence.*
- Its README names its own mechanisms: model providers, tools, skills, plugins, channels, companion
  apps/nodes, and an "MCP Registry" — <https://github.com/openclaw/openclaw>.

**What it actually is: a generic MCP client plus first-party plugins, no broker.** Servers are
declared under `mcp.servers` over streamable HTTP, SSE or stdio; discovery is manual
(`openclaw mcp doctor <name> --probe`); MCP tools stay subject to the same tool-profile controls as
built-ins — <https://docs.openclaw.ai/cli/mcp>. Allowlisting is `tools.sandbox.tools.alsoAllow`,
which takes exact names **or server globs like `outlook__*`** —
<https://docs.openclaw.ai/gateway/config-tools>. `openclaw/mcporter` is a first-party CLI/runtime for
listing and calling MCP tools — <https://github.com/openclaw/mcporter>.

Pipedream *does* appear, as **ClawHub community plugin "Pipedream Connect v1.6.0" by
@maverick-software** (MIT-0) — a third-party publisher, one optional plugin among thousands:
<https://clawhub.ai/maverick-software/pipedream-connect>.

**Beware the search results.** Most "OpenClaw + Composio" hits are Composio-owned forks
(`ComposioHQ/openclaw-composio`, `ComposioHQ/secure-openclaw`) or a `composio-community` org. Vendor
forks are not evidence about upstream.

**And OpenClaw has no read/write mutation taxonomy for MCP tools either** — the same gap Anya solves
by hand in `tools/*/tool-classification.ts`. There is nothing to copy here; this codebase is ahead.

### 28.2 Payload retention — only one provider clears the bar

The operator's condition (2026-08-13) was: a broker is acceptable **only if payloads are not stored**.

| Provider | Payloads stored or proxied? | Residency |
|---|---|---|
| **Pipedream** | **Only explicit non-retention claim found**: *"Pipedream does not store or log request payloads or response bodies when you use Connect via API or MCP"* — <https://pipedream.com/docs/privacy-and-security/> | **`us-east-1` only.** No EU/India |
| **Zapier** | Stores. *"Customer data is stored in AWS US-East 1"*, History activity logs, configurable retention, no non-retention claim — <https://docs.zapier.com/mcp/manage/security> | us-east-1; *"Region-specific residency not available unless otherwise agreed"* |
| **Klavis** | **Explicitly stores everything**: *"by default, store all your data and all your interactions with our servers, our APIs"*, covering *"API calls, requests and responses"*, retained *"for as long as necessary"* — <https://www.klavis.ai/privacy-policy> | Not specified |
| **Composio** | **Silent.** `docs.composio.dev/docs/security` 404s; `trust.composio.dev` discloses nothing on payload storage | Could not verify |
| **Arcade.dev** | Could not verify (`arcade.dev/security` and `docs.arcade.dev/home/security` both 404) | Could not verify |
| **Nango** | Could not verify (`nango.dev/security` redirects to a GitHub security policy with no data-handling content) | Could not verify |

Pipedream is US-only, so DPDP §8(2) still requires a processor contract, and §8(1) liability holds
*"irrespective of any agreement to the contrary"* (see §29 on DPDP).

### 28.3 Mutation metadata — the architectural crux

Anya classifies every tool `read`/`write`/`immediate` and **defaults anything unclassified to
`write`**, which then requires a human confirmation. A broker exposing thousands of unclassified
tools would gate everything and be unusable. So: does any broker expose a machine-readable
read-vs-write signal?

| Provider | Signal | Verdict |
|---|---|---|
| **Pipedream** | Full MCP `ToolAnnotations` on its Connect actions listing — *"readOnlyHint: If true, the component does not modify its environment"*, plus `destructiveHint`, `idempotentHint`, `openWorldHint`, and `component_type` — <https://pipedream.com/docs/connect/api-reference/list-actions> | **Real, but all hints nullable** — absence is common and must fall through to the `write` default |
| **Zapier** | No annotations (zero hits across their doc corpus). But a **structural** split: `execute_zapier_read_action` vs `execute_zapier_write_action` as separate meta-tools — <https://docs.zapier.com/mcp/overview/how-tools-work> | **Two names to classify instead of thousands** — fits our model cleanly |
| **Composio** | **None.** Documented mitigation is a *prompt string*: "Ask for confirmation before creating, updating, or deleting data" | **Rejected on this line alone** — a prompt is not a boundary, which is exactly how our own gate ended up inert (plan 0001) |
| **Arcade** | Partial: an `Operation` enum with `destructive` defaulting `True`, documented **for tools you author**; prebuilt-catalog coverage unverified. Does document pre-execution hooks that can block any call, and access hooks returning *"the subset of tools the user can access"* — <https://docs.arcade.dev/en/guides/contextual-access> | Closer to our layer-3 handler than to metadata |
| **Klavis** | Instance-wide `isReadOnly` boolean only | Too coarse |

**Two constraints bound all of the above.**

MCP's own spec defaults match our posture (`readOnlyHint` defaults **false**, `destructiveHint`
**true**) but also states clients **"MUST consider tool annotations to be untrusted unless they come
from trusted servers"** — <https://modelcontextprotocol.io/specification/2025-06-18/server/tools>. A
broker's annotation is a pre-fill, never the authority.

**Measured against our own Notion server.** Diffing `@notionhq/notion-mcp-server`'s live `tools/list`
against `src/tools/notion/tool-classification.ts`: **24 tools; `readOnlyHint` present on 12, agreeing
12/12 with our hand review, zero disagreements; absent on 12 — including `API-post-search` and
`API-query-data-source`, both genuine reads.** So annotations are a sound CI cross-check and a
useless authority: under spec defaults those two reads would be gated as writes, which is precisely
the unusability failure to watch for.

**Action this implies** (not yet built): extend `scripts/inspect-mcp-tools.ts` — which currently
captures only `name`/`description`/`inputSchema` — to record annotations and diff them against
`tool-classification.ts`, failing on *disagreement* while tolerating absence. That converts a manual
review into a regression test.

### 28.4 Buffer as a self-authored MCP wrapper (verified 2026-08-13)

Asked as an alternative to Pipedream. Verified from
<https://support.buffer.com/article/859-does-buffer-have-an-api>:

- **API on every plan including Free**: 1 key, **3,000 requests / 30 days**, with additional 15-minute
  and 24-hour windows.
- **GraphQL**, at `api.buffer.com` — not REST, and explicitly *"not the same as Buffer's older/legacy
  API"*.
- Personal API keys for your own connected channels; OAuth for third-party apps. *"Currently, only an
  organization owner can create API keys."*
- **Buffer brokers the platform connections**: you do **not** need your own Instagram, X or LinkedIn
  developer apps. This is §27's Model A.

**Could not verify:** whether the API distinguishes a LinkedIn **company Page** from a personal
profile. The support article does not address it and `developers.buffer.com`'s landing page does not
enumerate channel types. **This is the fact that decides Buffer for our use case** — the chapter needs
org-page posting — and it needs checking against `developers.buffer.com/reference.html` or by
connecting.

**Why it fits this codebase unusually well, if that one fact checks out.** Buffer has no official MCP
server, so we would author a thin wrapper — the same shape as `tools/memory/` and `tools/archive/`,
which are self-authored. That **sidesteps §28.3 entirely**: we choose the tool names, so
classification is exact by construction, with no annotations to trust and no vendor taxonomy to
track. It also collapses three platform integrations into one credential and one rate limit.

### 28.5 Pipedream MCP is fully hosted — zero per-app integration code (verified 2026-08-13)

Operator's requirement (2026-08-13): *"use pipedream directly without doing any integration … I want
to offload everything to pipedream and I will just connect my user accs, for any mcp"*. Verified
against <https://pipedream.com/docs/connect/mcp/developers>:

- **One hosted endpoint for every app**: `https://remote.mcp.pipedream.net/v3`. No per-app server, no
  per-app code, nothing to write per integration.
- We authenticate with **OAuth client credentials** → bearer token.
- Five headers per request: `Authorization`, `x-pd-project-id`, `x-pd-environment`
  (`development`|`production`), `x-pd-external-user-id`, and **`x-pd-app-slug`** (`notion`, `linear`,
  `gmail`, …).
- **Account connection is handled for us.** If the user has no connected account for the app, the MCP
  server returns a connect URL
  (`https://pipedream.com/_static/connect.html?token=ctok_…&connectLink=true&app={appSlug}`); the user
  authorises in a browser tab and **Pipedream stores and refreshes the token**.

Three consequences that matter for this codebase, none of them blockers:

1. **`x-pd-app-slug` is per-request, so the tool list stays bounded per app.** That is a better fit
   than a single undifferentiated catalogue: it maps onto ADR 0011 §3 **layer 1** unchanged — we mount
   one MCP server config per app slug, and omitting an app is still "the server is absent, not
   disallowed". The thousands-of-tools problem does not arise.
2. **`x-pd-external-user-id` must never be a WhatsApp JID.** A JID is a phone number, and this header
   is sent to a third party. Use the `contacts` row's uuid (or a stable hash), for the same reason
   `agent/untrusted.ts` renders `anonymousLabel` instead of a JID in prompts.
3. **Whose accounts?** The header is per-end-user, so both shapes are available and it is a real
   decision, not a default:
   - *chapter-level* — one external user id for the org, one set of connected accounts, and Anya's own
     `identity/` capability model decides which member may use them. This matches how the single
     `NOTION_TOKEN` works today and needs no per-member onboarding.
   - *member-level* — each member connects their own accounts. Necessary only if members are meant to
     act as themselves rather than as the chapter.

Combined with §28.2 (the only explicit non-retention claim) and §28.3 (real `ToolAnnotations`),
Pipedream is the only broker surveyed that satisfies the operator's stated condition **and** gives the
classification layer a machine-readable pre-fill. Annotations remain nullable, so
`classifyTool`'s `write` default still does the real work.

**Not yet verified:** Pipedream's pricing model for Connect/MCP at this volume, and whether the
`us-east-1`-only residency (§28.2) is acceptable once a DPDP processor contract is in place.

### 28.6 Live verification against a real account (verified 2026-08-13)

Everything above §28.5 was sourced from Pipedream's docs, never executed — flagged throughout
`tools/pipedream/` as the same category of risk ADR 0011 §4 exists to close. A real project (`anya`,
`proj_Das5Xno`) was provisioned via the `pd` CLI (`pd init connect`, choosing "Basic Managed Auth
Demo" to get working example code rather than guessing at the connect flow) and used to run every
call this codebase's `tools/pipedream/client.ts` makes, for real.

**Token minting** (`POST /v1/oauth/token`, client-credentials grant): confirmed exactly as
documented — a JWT-shaped bearer token in an `access_token` field, no surprises.

**Tool listing was wrong, and is now fixed.** The REST `GET /v1/connect/{project_id}/actions?app=`
endpoint `listAppTools` called does not return MCP `ToolAnnotations` — confirmed against
`@pipedream/sdk`'s Fern-generated `Component` type (`{key, name, version, configurableProps,
description, componentType, stash}`, no annotation fields at all). That endpoint is Pipedream's
*workflow-component* catalog, a different surface from the MCP protocol's own `tools/list`. Fixed by
having `listAppTools` open a real MCP client connection to `PIPEDREAM_MCP_ENDPOINT` (the same
endpoint and headers a live session already uses) and call `tools/list` directly.

**Once fixed, annotation coverage measured genuinely excellent** — a different, better result than
§28.3's 12/24 measurement against `@notionhq/notion-mcp-server` (a different vendor's server
entirely, not a re-measurement of the same thing):

| App slug | Tools | Annotated |
|---|---|---|
| notion | 12 | 12 (100%) |
| slack | 37 | 37 (100%) |
| google_sheets | 8 | 8 (100%) |
| gmail | 11 | 11 (100%) |
| github | 25 | 25 (100%) |

93 tools, zero missing annotations. This does not license removing `tool-classification.ts`'s
`write` fail-safe — five apps is not proof of every app, the MCP spec's own untrusted-annotation
posture doesn't change because one broker has behaved well so far, and Pipedream's own coverage
could regress between refreshes. But it is a materially better starting point than assumed.

**The connect-token endpoint is real and matches §28.5's documented shape.**
`POST /v1/connect/{project_id}/tokens` with `{ external_user_id }` returned a genuine `ctok_…`
token, a `connect_link_url` (`https://pipedream.com/_static/connect.html?token=ctok_…&connectLink=
true`), and an `expires_at` roughly **4 hours** after creation — resolving plan 0003's open question
#4 on lifetime. `CreateTokenOpts` (confirmed against the SDK's Fern-generated Raw request type) has
no `app` field, so the link is not pre-scoped to one app at creation — the caller appends `&app=
<appSlug>` itself, per the shape §28.5 documents. **Still unverified:** whether the token is
single-use (would require completing a real browser OAuth flow to observe).

**Connection-completion check, resolved without needing webhook infrastructure.** The SDK's
`accounts.list({ appId, externalUserId })` (REST `GET /v1/connect/{project_id}/accounts`, filterable
by app and external user) lets a caller ask "has this person actually finished connecting this app
yet?" on demand — `CreateTokenOpts` also has an optional `webhookUri` for push notification instead,
unexplored since polling on next use is simpler and sufficient for a first version.

## 29. Real, current model pricing for usage/cost tracking (verified 2026-08-14)

Plan 0005 Phase 3's usage tracking (real dollar cost, one org-wide pool, warn-then-block) needs real
per-token rates for the two call sites that report only raw token counts rather than a pre-computed
cost (the cheap-model classifiers, OpenAI embeddings). Verified directly against each vendor's own
current pricing page, not recalled from training data — see `src/usage/pricing.ts` for where these
are actually used.

**A real discrepancy was caught doing this the careful way.** Cached/remembered pricing for Claude
Sonnet 5 said $3/$15 per million input/output tokens, with a "$2/$10 introductory rate through
2026-08-31." The live pricing page (`platform.claude.com/docs/en/about-claude/pricing`, checked
2026-08-14) states the $2/$10 rate is now **permanent** — the scheduled September 2026 increase to
$3/$15 will not happen. Using the remembered figure would have silently overbilled every Sonnet 5
call by 50% the moment "introductory" was assumed to have expired — exactly the failure mode this
guardrail exists to catch.

| Model / service | Unit | Rate (USD) | Source | As-of |
|---|---|---|---|---|
| Claude Sonnet 5 (`claude-sonnet-5`) — input | per MTok | $2.00 | platform.claude.com/docs/en/about-claude/pricing | 2026-08-14 |
| Claude Sonnet 5 — output | per MTok | $10.00 | same | 2026-08-14 |
| Claude Sonnet 5 — cache write (5-min TTL) | per MTok | $2.50 | same | 2026-08-14 |
| Claude Sonnet 5 — cache write (1-hour TTL) | per MTok | $4.00 | same | 2026-08-14 |
| Claude Sonnet 5 — cache read | per MTok | $0.20 | same | 2026-08-14 |
| Claude Haiku 4.5 (`claude-haiku-4-5-20251001`) — input | per MTok | $1.00 | same | 2026-08-14 |
| Claude Haiku 4.5 — output | per MTok | $5.00 | same | 2026-08-14 |
| Claude Haiku 4.5 — cache write (5-min TTL) | per MTok | $1.25 | same | 2026-08-14 |
| Claude Haiku 4.5 — cache write (1-hour TTL) | per MTok | $2.00 | same | 2026-08-14 |
| Claude Haiku 4.5 — cache read | per MTok | $0.10 | same | 2026-08-14 |
| OpenAI `text-embedding-3-small` | per MTok | $0.02 | developers.openai.com/api/docs/pricing | 2026-08-14 |

**Cache-write rates are recorded here but not yet used in `pricing.ts`** — none of this codebase's
cheap-model call sites currently report a cache-write token count separately from input tokens
(only input/output/cache-read), so there is nothing to bill at that rate yet. Worth revisiting if a
call site starts reporting it rather than leaving the rate unused indefinitely without a reason.

**The main turn's own cost never uses this table at all.** `ResultEvent.usage.costUsd`
(`vendor/rocky-proxy/core/src/usage.ts`) is a real, Claude-reported dollar figure this codebase reads
verbatim — confirmed directly in a real protocol trace (`total_cost_usd` on the CLI's own `result`
event), not computed by hand from a pricing table the way the classifier/embedding calls are.

**Pipedream Connect pricing — deliberately left unverified, not guessed.** Pipedream's own marketing
pricing page (`pipedream.com/pricing`) is client-side rendered and returned no extractable numbers
across several fetch attempts. What *was* confirmed from Pipedream's own docs (not the marketing
page) is the billing **model**: Connect usage is metered by compute/tool-call credits (1 credit = 30
seconds at 256MB, scaling with memory) plus a count of distinct external users who've connected
through the app; Connect is free in development, paid in production. A specific dollar figure ("$99/mo
base, 100 included users, $2/additional user") appears only on third-party summary sites, never on
Pipedream's own page directly — not used here, and not included in this codebase's usage ledger.
Confirm directly against a real Pipedream invoice or account rep before ever trusting a number for
this specific line.

## 30. Neon branching — considered and not used for mock-test isolation (verified 2026-08-21)

A real incident (2026-08-20/21, see `scripts/sync-mock-db.ts`'s header) needed `pnpm mock:whatsapp`
moved off the real production database entirely. Neon's own branching feature was the first
candidate — verified directly against Neon's own docs and pricing page, not assumed:

- **Branches are genuinely, fully isolated.** Neon's docs state a branch "is isolated from its
  originating data" via copy-on-write, and writes to a branch are saved as a delta that never
  reaches the parent — "does not increase load on the parent branch or affect it in any way."
  <https://neon.com/docs/introduction/branching>
- **Creation is one CLI command**: `neon branches create` returns a ready-to-use connection string
  directly in its response. <https://neon.com/docs/guides/branching-neon-cli>
- **Free-tier limit: 10 branches per project, 0.5 GB storage per project** — confirmed on Neon's own
  pricing page, not a third-party summary. <https://neon.com/pricing>

**Not used, for one reason: branch storage is shared with the parent project.** A Neon branch
containing this deployment's real `messages`/`memories` would count against the *same* 0.5 GB/project
quota `AGENTS.md` already treats as a live, actively-managed constraint (`EMBEDDING_DIMENSIONS` was
chosen specifically to fit inside it). A full-database branch also means real chat content
physically exists in a second location — more data than mock testing actually needs, and exactly the
category of thing this org's confidentiality rules single out. `scripts/sync-mock-db.ts` copies only
`organizations`/`domains`/`role_tiers`/`contacts`/`directory_profiles`/`chapter_groups`/
`group_participants`/`role_grants` into a genuinely separate, tiny database instead (a free local
`pgvector/pgvector:pg17` container by default) — smaller footprint, and portable to any Postgres, not
Neon-specific. Branching remains the right tool for a different job this codebase doesn't have yet
(schema-migration testing, a preview deploy per PR) — revisit if one comes up.

## 31. Dead-man's-switch monitoring — healthchecks.io (verified 2026-08-21)

The 2026-08-21 outage went two hours before a human noticed. `scripts/health-check.ts` now covers
liveness and can run an operator-supplied `ANYA_ALERT_COMMAND`, but that command runs **on the VM**,
so it is silent in exactly the case it is most needed: the box itself being gone. Closing that needs
an external service that alerts on the *absence* of a signal. Verified against the vendor's own
docs and pricing page, not a third-party summary:

- **Free tier ("Hobbyist", $0/month): 20 checks, 100 log entries per check.** Comfortably more than
  one deployment needs. The next tier, "Supporter" at $5/month, is explicitly the same feature set —
  a voluntary-support option, not an upgrade; the first tier with real differences is "Business" at
  $20/month, which adds SMS/WhatsApp credits and email support. <https://healthchecks.io/pricing/>
- **Ping API**: `https://hc-ping.com/<uuid>` for success, `/<uuid>/fail` for failure, plus `/start`
  and `/log`. "HEAD, GET, and POST request methods" are all accepted. On POST, "If the request body
  looks like a UTF-8 string, Healthchecks.io stores the request body (limited to the first 100 kB
  for each received ping)" — which is why `pingHealthMonitor` POSTs the failure summary rather than
  sending a bare ping: the monitor's own log then shows *why*, not merely that something broke.
  <https://healthchecks.io/docs/http_api/>
- **Rate limit**: "If you ping a check more than 5 times per minute, some of the requests may get
  rate limited and not recorded to the database," with repeated violations risking an IP block.
  `anya-health-check.timer` fires every 5 minutes — one ping per run, 25× under the limit.
  <https://healthchecks.io/docs/http_api/>
- **Open source, BSD 3-clause, self-hostable.** The official repository states "Healthchecks is
  licensed under the BSD 3-clause license" and ships "a reference Dockerfile and prebuilt Docker
  images for every release." <https://github.com/healthchecks/healthchecks>

**Why this vendor.** The last point is the one that decided it, against this codebase's own
vendor-mortality rule (§21's Proxycurl precedent, and rule 11's "no vendor type crosses a module
boundary"). Every alternative considered — Better Stack, UptimeRobot, Cronitor — is closed SaaS,
where the failure mode is the monitoring disappearing and taking the only outage signal with it.
healthchecks.io being BSD-licensed and self-hostable means the exit path is running the same
software ourselves, not re-integrating a different vendor. It also costs nothing here in module
terms: the integration is one `fetch` to a URL from `.env`, no SDK, no dependency, and swapping to
any other ping-on-success service is a URL change.

**The ping URL is capability-bearing** — anyone holding it can mark the check healthy, which is a
silent way to disable the alarm. Treated as a credential: it lives only in `.env`, is never logged
(`pingHealthMonitor` reports the HTTP status, never the URL), and belongs in the rotation list
alongside every other secret.

## Sources for platform-policy claims

- Meta Groups API (8 participants, OBA, invite-only, 10k groups/number, 1 Cloud API business
  per group) — <https://developers.facebook.com/documentation/business-messaging/whatsapp/groups>
- Instagram content publishing permissions, Advanced Access, 2-4 week review —
  <https://developers.facebook.com/docs/instagram-platform/content-publishing> (as summarised by
  <https://www.netrows.com/blog/instagram-graph-api-guide-2026> and
  <https://zernio.com/blog/instagram-api>)
- TikTok Content Posting API: unaudited → private-only, 5 users/24h, separate audit for public
  — <https://developers.tiktok.com/doc/content-posting-api-reference-direct-post> and
  <https://developers.tiktok.com/doc/content-sharing-guidelines>

## Recommended stack

| Need | Choice |
|---|---|
| WhatsApp transport | keep `whatsapp-web.js` (dedicated SIM) |
| Agent runtime | rocky-proxy `@rocky-proxy/sdk` → Claude Agent SDK |
| Task/ownership source of truth | Notion via `@notionhq/notion-mcp-server` (MCP stdio) |
| Social posting | self-hosted Postiz, wired as **Postiz MCP over HTTP** |
| Reminders / deadline warnings | existing `cron` per-minute tick querying Notion |
| Per-sender permissions | your own JID→role resolver + per-role `SessionOptions` |
| Personality | `systemPrompt` |

Net: **two external repos** (Notion MCP, Postiz). Everything else is wiring you already own.
