# 0012. Sticker sending, inbound image support, and a mock WhatsApp testing environment

- **Status:** accepted
- **Date:** 2026-08-11

## Context

Phase 4 (ADR 0011) shipped `agent/` with no way to verify it end to end: nothing in this project
had ever exercised a real `claude-cli` session, a real Notion MCP round-trip, or a real reply
through the full trigger-gate → capability-resolution → session pipeline together. Testing meant
either unit tests against fakes (thorough, but proves nothing about the real integrations) or
pairing a real WhatsApp account (the one thing explicitly *not* wanted for iterative development).

Three requests arrived together and are recorded as one ADR because they turned out to depend on
each other in the design, even though they started as separate asks:

1. **A mock WhatsApp environment** — multiple mock "numbers" with real roles, multiple mock
   chats, driven with no phone and no WhatsApp account, but everything *else* real (Claude,
   Notion, Postgres).
2. **Sticker sending** — Anya should be able to send a WhatsApp sticker "depending on her mood or
   need," not on a fixed command.
3. **Inbound image support** — specifically the receiving direction: someone sends a photo, Anya
   should be able to see and reason about it.

## Decision

### 1. A new adapter, not a new test tier: `src/transport/mock/`

A `WhatsAppTransport`-conforming adapter driven interactively by a human (`scripts/mock-whatsapp.ts`,
a terminal REPL), distinct from `transport/fake/` (driven by test code, run in `pnpm test`). Both
exist for the same reason (`agents/conventions/vendor-adapters.md` rule 5 — every port needs a
fake so callers are testable without a live vendor) but serve different audiences: `fake/` proves
"this code is structurally correct" in CI; `mock/` proves "this whole system actually produces a
sensible reply from a real Claude session" in a human's own terminal, with no real WhatsApp
account anywhere in the loop.

Only the transport is mocked. `identity/`'s trigger gate and capability resolution, `agent/`'s
session construction, and — with real credentials in `.env` — a real Claude session and real
Notion MCP calls all run unchanged. `scripts/mock-whatsapp.ts` seeds its own fixture organization
(`slug: "anya-mock"`, never `gdg.example.ts` — must never collide with a real seeded org) with six
people spanning every access-resolution path this system distinguishes: a `top_lead`, two
`domain_lead`s in different domains, a `core` member, a `member` with an explicit grant
(directory-sync-shaped), and one person with **zero** `role_grants` rows at all who doubles as the
organiser-DM-bypass test subject (`identity/access.ts`'s unconditional-trust path, verified the
same way it would need to work for a real deployment before an organization is seeded).

**Verified, not assumed, working**: this environment produced a real, in-persona, correctly
data-honest reply from a live Claude session on the first real run (2026-08-11) — the first time
any part of this project's `agent/` pipeline had been exercised against a real model. Also
surfaced, empirically: `claude-cli` authenticates off the CLI's own already-logged-in session even
without `ANTHROPIC_API_KEY` set in `.env,` confirming the headless-auth fallback
`vendor/rocky-proxy/claude-cli/src/auth.ts` documents is real, not theoretical.

`handleIncomingMessage` (`agent/handle-message.ts`) is the shared sequencing both `src/index.ts`
and `scripts/mock-whatsapp.ts` call — extracted specifically so the mock environment exercises the
*actual* production logic, not a hand-copied twin that could quietly drift from it.

### 2. Sticker sending: an enum-constrained marker in the reply text, not a tool call

The model ends its reply with `[[sticker:mood]]` when a sticker genuinely fits; `turn.ts` strips
the marker from the visible text and validates the mood against `STICKER_MANIFEST`'s own keys
(`isStickerMood`) before ever treating it as real. An unrecognised or hallucinated mood is silently
dropped — never sent, never cast through.

**Rejected: a dedicated MCP tool / local server for this.** The initial design reached for one,
reasoning from `agents/architecture/integrations.md`'s "every Action is an `mcpServers` entry" —
but that rule is about *external app integrations* (Notion, Sheets), not about composing Anya's
own reply. A sticker choice is part of what to say, not a call to another system — putting it in
the reply text avoids an entirely new MCP lifecycle (a loopback HTTP server, port binding, a
mid-turn round-trip) for something that fits naturally into the text stream already being
consumed.

**Enum-constrained by construction, not free text — checked against real prior art, not assumed
to be the right call.** A research pass across open-source WhatsApp bots and LLM-driven
sticker/reaction tools (2026-08-11) found exactly one credible example of this shape: a Zalo bot
(`jarvis-persona-agent`) generating a Pydantic enum dynamically from its sticker manifest's own
keys, specifically to prevent the model emitting an invalid value. It also found the opposite,
in a real, shipped tool: `aiteks-ltda/mcp-evolution-whatsapp-api`'s `send_sticker` MCP tool takes
`sticker: z.string()` with **no constraint at all** — the model can pass anything, and
persona-consistency has nowhere to be enforced except a system-prompt instruction outside the
schema. `isStickerMood`'s validation is deliberately closer to the first pattern than the second.

**Sticker assets**: 22 stickers, hand-curated from a 30-sticker fan-made "Anya Forger SpyxFamily"
WhatsApp pack (sticker.fan), each named by mood after actually viewing the image — never inferred
from a filename or ID. Two of the pack's 30 were excluded outright: one depicted a visibly
different character, one had a colour palette/hairstyle that couldn't be confidently confirmed as
Anya. `src/agent/persona/stickers/manifest.ts` records the full provenance note, including that
this is fan-made art of a copyrighted character — the same category of exposure the persona's
entire voice already carries (`persona.md`), not a new one, but worth stating plainly rather than
treated as a non-issue.

**Verified, not assumed**: `zaileys`' `MessageBuilder.sticker(src, opts)` accepts a `Buffer`
directly; a WebP source (this project's own asset format) passes through zaileys' internal media
pipeline **unresized** — only EXIF metadata gets rewritten (checked against
`node_modules/zaileys/dist/media/media.d.ts` and confirmed by the research pass against zaileys'
own source). Meta's Cloud API sticker spec requires only `.webp`, ≤100 KB static — no dimension
requirement — so this project's ~30-40 KB, ~370px stickers need no resizing to the commonly-cited
512×512 convention, which turns out to be a sticker-*pack*-tooling convention, not a message-send
requirement.

### 3. Inbound images: lazy download, a closed MIME-type union, never a blind cast

`InboundMessage.image: InboundImage | null` — `null` unless `kind === "image"` **and** the
vendor's mimetype mapped onto one of the four types rocky-proxy's `ImageAttachment` actually
accepts (`image/jpeg`, `image/png`, `image/gif`, `image/webp`; verified against
`vendor/rocky-proxy/core/src/messages.ts`). An unmapped mimetype degrades to `null`, the same
"unsupported never crashes, it degrades" convention `MessageKind` already uses — never a cast that
could reach the SDK with something it doesn't accept.

`download(): Promise<Buffer>` is lazy on purpose: the trigger gate runs before anything downloads
image bytes, so a message nobody addressed to Anya never costs bandwidth. `turn.ts` only calls it
when actually building the session's `MessageInput`, after every earlier gate has already passed.

**A real, latent bug this caught before it shipped**: the original message-handling gate was
`if (message.text === null) return;` — which would have silently dropped every image sent with no
caption, since an image-only message has `text: null`. Fixed to
`if (message.text === null && message.image === null) return;`, and `AgentTurnInput.text` widened
to `string | null` to match. Caught by review before any real image ever reached the gate, not
after.

**Scope, stated plainly**: only the receiving direction is built. Anya sending an image
(screenshots, generated diagrams) was explicitly out of scope for this pass.

**Verified after this ADR's first draft, updated to match**: whether `claude-cli` actually forwards
image attachments through to a real Claude call was initially left as an open question — rocky-proxy's
own comment only promises that a backend *without* image support "receives the text content only
and emits a non-fatal error," which says nothing about whether `claude-cli` has that support in the
first place. Run directly against `runTurn` with a real image (one of this project's own sticker
files, `image/webp`, no caption) and a real session: Claude correctly saw and described the image's
actual content, in-persona, with no error. Confirmed, not assumed.

## Consequences

**Easier**: any future local, low-stakes "part of composing the reply" behaviour (an emoji
reaction, a reply-length hint) has a precedent to follow — a marker in text, validated against a
closed set, rather than a new MCP server per idea. The mock environment is reusable for testing
future phases the same way — already proven for `tools/automations/` and `tools/connections/`
(plans 0003/0004), both of which post-date `social/publish/`'s removal (2026-08-14) as a planned
phase.

**Harder / still open**: sticker EXIF metadata (pack name, custom emoji tags) is unreachable
through zaileys' public `MessageBuilder.sticker()` entry point — it hardcodes `emojis: ['🤖']`
with no override. Not a blocker for this feature (mood selection happens before the sticker file
is chosen, not via WhatsApp's own metadata), but recorded so nobody assumes it's configurable
later without checking zaileys' source again. The mimetype-mapping guard in `normalise.ts` reads
`ctx.media` directly off the raw, not-zod-validated context object (zaileys' `MediaAttachment`
carries methods, which zod cannot validate as data) — a deliberate, documented exception to
`schema.ts`'s otherwise-zod-everything convention, not an oversight.

## Alternatives considered

**A loopback HTTP MCP server for `send_sticker`.** Rejected — see §2. Would have added a server
lifecycle, a port, and a mid-turn round-trip for something that fits naturally in the existing text
stream, and the `agent/`↔`transport/` coupling it would have required (an `OutboundActions`
interface bridging the two) disappears entirely once the sticker choice is just part of what
`AgentTurnResult` already returns.

**A general-purpose external cron-job service, considered separately but recorded nowhere until
now**: not part of this ADR, but the same "verify against the real constraint before reaching for
an external service" instinct applied when the user asked about `cron-job.org` for `scheduler/` —
rejected on the same grounds (an in-process timer plus durable state already served by
`croner` + Postgres has no real gap an external service would close, and would add a new public
endpoint and a new external single point of failure for no benefit). Recorded here only because it
was reasoned through in the same conversation and the same instinct is the throughline.
