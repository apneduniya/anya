# 0002. Use `zaileys` as the WhatsApp transport library

- **Status:** accepted
- **Date:** 2026-08-10

## Context

Anya must join and operate in an **existing** WhatsApp group with more members than the official
API permits. WhatsApp's official Business Cloud API caps groups at 8 participants, requires an
Official Business Account, is invite-only, and can only manage groups it creates (research §1).
That rules the official path out entirely, so the transport must be an unofficial library.

Four candidates were evaluated (research §16, §17):

| Library | npm/week | Notes |
|---|---|---|
| `zaileys` v4.8.5 | 443 | wraps `baileys ^7.0.0-rc13`; single maintainer |
| `baileys` | 860,682 | the upstream `zaileys` wraps |
| `whatsapp-web.js` | 102,042 | proven, but requires Puppeteer/Chromium |
| `chat-adapter-zaileys` | 66 | v0.2.3, 5 weeks old, vendor-flagged experimental — rejected outright |

`zaileys` provides, out of the box: pairing-code and QR auth, automatic session persistence,
group participant metadata **including admin flags** (`groups.mdx:120`, example at `:130` —
required by the role-resolution design in `architecture.md` §4.3), natively decrypted poll votes,
native button rendering, quoted replies, typing indicators, and `fetchMessages()` with backward
pagination.

## Decision

Use **`zaileys`**, consumed only through the `transport/` module's public surface.

No code outside `transport/` may import `zaileys` or reference its types. `transport/` exposes a
normalised inbound message shape and a send interface; everything above it is library-agnostic
(`architecture.md` §3).

## Consequences

**Easier:** every capability the design needs — admin flags for roles, session persistence across
restarts, pairing codes — exists on day one instead of being written. Meaningfully less transport
code, and less of the fiddly reconnect/auth-state logic that is easy to get subtly wrong.

**Harder / accepted risks:**

1. **Thin ecosystem.** 443 downloads/week and a single maintainer (`zeative`, who maintains both
   `zaileys` and the rejected Chat SDK adapter). Bus factor of one on the most fragile layer in
   the system.
2. **Pre-release upstream.** It depends on `baileys ^7.0.0-rc13` — a release candidate. Breakage
   from RC churn is plausible.
3. **WhatsApp ToS.** Unofficial automation violates WhatsApp's terms; bans on the linked number
   are a documented outcome. Mitigated by a **dedicated SIM, never a personal number** — recorded
   as a hard rule in `AGENTS.md`.

**Why the risk is acceptable:** the `transport/` abstraction was mandated by the architecture
before this decision, for independent reasons. Because no module above it knows the library
exists, switching to `baileys` directly costs roughly a day of writing pairing/session/normalise
glue — not a rewrite. This decision is therefore cheap to reverse, which is what makes taking the
ergonomic option reasonable rather than reckless.

**Trigger to revisit:** upstream RC instability causing repeated breakage, the maintainer going
inactive for a quarter, or a needed capability missing from the wrapper. In any of those cases,
drop to `baileys` behind the same interface.

## Alternatives considered

**`baileys` directly** (860k downloads/week). The stronger option on ecosystem depth and bus
factor, and it was recommended. Rejected because the ergonomics `zaileys` supplies — pairing
codes, session persistence, admin flags, poll decoding — would have to be written by hand inside
`transport/` anyway, and the abstraction already caps the downside of choosing the wrapper. If the
revisit triggers above fire, this is the fallback.

**`whatsapp-web.js`** (22,376 stars, Apache-2.0, verified `isAdmin`/`isSuperAdmin` in
`GroupChat.js:9-10`). The most proven option, and the prior `WhatsBot` codebase used it. Rejected
because it drives a real browser via Puppeteer, adding roughly 500 MB of resident memory to a
4 GB VM for no capability Anya needs.

**Chat SDK's `chat-adapter-zaileys`.** Rejected: ⭐2, v0.2.3, five weeks old, and filed by Vercel
itself under `/adapters/community/` with an experimental warning. Chat SDK's own official WhatsApp
adapter is Business Cloud API, which cannot reach an existing group, and its core has zero
permissions layer (research §18).
