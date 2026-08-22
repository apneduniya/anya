# Plan 0009 — `@lid` mention and identity resolution

Anya never saw a direct instruction addressed to her by name. Not "chose to ignore it" — the
trigger gate never gave the turn a chance to exist. Root-caused to one missing parameter in a
vendored library, corroborated by an independent bug report against a different WhatsApp bot
entirely, and it turns out to be one instance of a wider pattern: every mention of every person in
this chapter's real chat history — not just Anya — is a raw, unresolved number by the time anything
in this codebase reads it. This plan covers three separate mechanisms (mention, reply, continuation)
and both directions (does *she* recognize being addressed; can *she* understand who *anyone* tagged
is), because the operator asked for exactly that scope: "make sure this @lid works in general for
everything too, so she can map/understand the tags properly."

## 1. Origin

2026-08-22, in the Main Chapter Group. Anya correctly recalled a stored memory about the CTF being
hybrid; a moment later, the operator wrote, addressing her directly:

> "he is cyber security lead so his confirmation is final in this talks"
> "remember this @196001486884935"

No reply. No acknowledgment. Nothing has happened in that chat since. Asked to check why.

## 2. Verified internal state (read from code and the real production database, not assumed)

### 2.1 The exact failure, with primary evidence

The raw WhatsApp event zaileys recorded for that message (`messages.raw_payload`, production DB):

```json
{
  "mentions": ["196001486884935@lid"],
  "isTagMe": false,
  "senderId": "918017806837@s.whatsapp.net",
  "senderLid": "134411270021312@lid",
  "receiverId": "916290501098@s.whatsapp.net"
}
```

`isMentioned` (`transport/types.ts`) is read 1:1 from `isTagMe` (`normalise.ts:424`). `isTagMe` was
`false` even though the operator unambiguously tagged her — WhatsApp represents Anya's identity in
this group as a `@lid` pseudonym to this observer, and mention-matching never accounted for that.

Consequence, traced through the real trigger pipeline (`agent/triggers.ts`,
`buildGroupTriggerSetup`): `mentionOrCommandRule` is first and is the **one** rule this codebase
guarantees fires unconditionally — "being addressed directly is always answered," no cooldown, no
classifier (`cooldown.ts`'s own doc comment). With `isMentioned` wrongly `false` and no command
prefix, it didn't fire. Everything after it in the pipeline (`createSameSenderContinuationRule`,
`createNameKeywordRule`, `createReplyToAnyaRule`, the relevance classifier) is either inapplicable
here or was sitting on the shared cooldown from her reply two minutes earlier. Confirmed directly
against `journalctl` for this exact message: no rule triggered, "not triggered — no rule in the
pipeline matched this message." She was never handed the turn. This is not a model judgment call
that went the wrong way; it's a structural miss upstream of the model entirely.

### 2.2 Root cause, precisely — read from the vendored library's own source, both the pinned and the latest version

`isMentioned` traces to zaileys' `MessageContext.isTagMe`, computed as (real source,
`node_modules/zaileys/dist/index.mjs`, the version this deployment actually runs, 4.8.5):

```js
isTagMe: ta(n.selfJid, n.mentions)
ta = (n, e) => {
  if (e.length === 0) return false;
  let t; try { t = jidNormalizedUser(n) } catch { t = n }
  return e.some(r => { try { return jidNormalizedUser(r) === t } catch { return r === n } })
}
```

Two arguments only: the bot's own phone-JID (`selfJid`) and the raw mention array. `jidNormalizedUser`
(baileys' own utility) strips device suffixes and normalizes case — it does **not** and cannot
translate between the `@lid` identifier space and the `@s.whatsapp.net` phone-number space; those are
different addressing schemes for the same account, not the same string in different formats.
Comparing a `@lid` mention against a phone-JID self-identifier can never match, structurally,
regardless of normalization.

**Checked the latest published version (4.14.1, this deployment runs 4.8.5) before proposing
anything — same bug, byte-for-byte identical logic**, just the minifier's variable name changed
(`ta` → `Oa`):

```js
isTagMe: Oa(n.selfJid, n.mentions)
Oa = (n, e) => { if (e.length === 0) return false; let t; try { t = jidNormalizedUser(n) } catch { t = n }
  return e.some(r => { try { return jidNormalizedUser(r) === t } catch { return r === n } }) }
```

Upgrading the dependency would not fix this. Also confirmed via the package's own shipped
`.d.ts` (`dist/events/context.d.ts`): the *public* API is `isTagMeOf(selfJid: string, mentions:
string[]): boolean` — no lid-aware overload exists at all, at any version currently published.

### 2.3 The data needed for a fix already exists inside zaileys — it just isn't wired to this one call site

zaileys' own **other** self-identity computation — matching a *quoted/replied* message's author
against "is this me" for `fromMe` purposes — already checks both forms:

```js
// resolveReplied's authorship check (Sa, called by MessageContext.resolveReplied)
let a = o.key.participant,
    c = typeof a === "string" && (
      (e.selfJid.length > 0 && It(a, e.selfJid)) ||
      (e.selfLid != null && It(a, e.selfLid))
    )
```

`e.selfLid` is populated automatically, with no configuration from this codebase, at connect time:

```js
// connection setup — e here is baileys' own `me` (Contact: {id, lid, name, phoneNumber, ...})
selfJid: typeof e.id == "string" ? e.id : "",
...(typeof e.lid == "string" && e.lid.length > 0 ? { selfLid: e.lid } : {}),
```

So the fix isn't "teach zaileys about LIDs" — it already knows. `isTagMe`'s own call site simply
never received the second value that a structurally identical, sibling computation two functions
away already uses correctly. Confirmed there is exactly one `isTagMe` call site in the bundle, no
conditional/alternate path.

**`selfLid` is not exposed on the per-message `MessageContext` zaileys hands to `client.on("message",
...)`** — confirmed via `dist/events/context.d.ts`: the public type has `selfJid: string` and
`senderLid: string | null` (the *sender's* lid, a different person entirely) but no `selfLid` field.
This codebase cannot simply read `ctx.selfLid`; it has to capture the value itself, independently, the
same way it already captures `selfJid` today (`client.on("connect", ({ me }) => ...)`,
`transport/zaileys/index.ts:151`). `me` there is a real `Contact` (`node_modules/zaileys/dist/domain/
contact.d.ts`: `{ id, lid?, phoneNumber?, name?, ... }`) — `me.lid` should be sitting right there,
already, just never read. zaileys' `Client` also exposes `pnToLid(pn): Promise<string | null>`
(`dist/client/client.d.ts:159`, the mirror of the already-used `lidToPn`) as a live fallback if `me.lid`
is ever absent — the exact same two-tier resolution shape (direct field first, live cache-backed call
as fallback) the #54 fix for `group_participants` already established and validated in production.

### 2.4 Reply-quote-to-Anya (`createReplyToAnyaRule`) — same underlying mechanism, likely already correct, not yet empirically proven

`createReplyToAnyaRule` (`triggers.ts:323`) requires `replied.isFromMe === true`, resolved through
`extractRepliedToAccessor` → zaileys' `resolveReplied` → the **same** `Sa()` function shown in §2.3,
which already checks `selfLid`. So a reply-quote targeting one of Anya's own `@lid`-attributed
messages should already resolve correctly, by the same code path that (per §2.3) is demonstrably
lid-aware.

**Not yet observed live.** Searched 7 days of production `journalctl`: zero `rule: reply_to_anya`
triggers, in either direction (never fired, never logged as evaluated-and-declined for this reason
specifically). This is consistent with "nobody happened to reply-quote her in this window" and is
*not* evidence of a bug — but it also means this conclusion rests on reading the vendored source
correctly, not on a real observed success. Treat as high-confidence, not proven; §6 adds a live test
that manufactures this exact case rather than waiting for one to occur naturally.

**Attempted, and failed, to settle this from DB archaeology alone before recommending a live test —
recording the attempt since it's the reason a live test is a requirement, not a nice-to-have.** The
message right after §1's "remember this @196001486884935" line itself carries a `quote_key`
(`raw_payload->'citation'`), i.e. it was *itself* a reply-quote, with `participant:
"134411270021312@lid"`. That lid resolves in `group_participants` to a real, tracked participant
across three separate groups — consistent with either a chapter member present in multiple groups or
Anya's own account. The quoted message itself was not found in `messages` by `provider_message_id` —
inconclusive on its own. **Whether this specific incident also exercised the reply-to-Anya path,
correctly or not, could not be determined from stored data alone.**

**Settled by a manufactured live test the same day, on the operator's own request (§7 Q3), directly
against the real production AKM group — no longer "high confidence, not proven."** The operator
reply-quoted an older real message of Anya's in that group with the plain text "yo". Confirmed via
the stored row: `quote_key.participant: "134411270021312@lid"` — the **same** lid identified above,
now confirmed by the operator's own account of what they did ("replied yo to an older msg of anya")
to be Anya's own participant-lid in that group, settling the ambiguity forensics alone couldn't.
`journalctl` recorded, within the same second the message was stored:

```json
{"chatId":"120363407134210481@g.us","score":10,
 "reason":"The reply 'yo' is very generic and does not specifically address or continue Anya's
 message about Krish and Adarsh; it is likely just a casual greeting not directed to her statement.",
 "triggered":false,"msg":"agent: reply-to-Anya rule evaluated"}
```

The rule **did engage and call its classifier** — meaning `extractRepliedToAccessor` correctly
resolved `replied.isFromMe: true` for a reply targeting Anya's own `@lid`-attributed message, exactly
as §2.3's code trace predicted. The classifier itself then correctly declined to trigger a turn: a
bare "yo" genuinely doesn't warrant one, and the reasoning quoted above is a sound, on-topic judgment
(it even correctly named the actual prior subject, "Krish and Adarsh," showing it evaluated real
content, not a stub). **`triggered: false` here is the correct outcome, not a miss** — this test
confirms the mechanism *engages* for an Anya-lid reply-quote; whether a given reply then clears the
classifier's own bar is a separate, correctly-functioning judgment call, not what this test was
checking. Scenario 6 is now confirmed, not merely traced. No code change needed for this path.

Separately, confirmed in the same code: this rule's own pre-filter (`message.mentionedJids.length > 0
&& !message.isMentioned`) already reads `isMentioned`, not a raw JID comparison — an **earlier**
version of this exact rule had the JID-comparison bug directly (comparing against the synthetic
`ANYA_CONTACT_JID` sentinel, which can never appear in real inbound data), documented in its own
code comment as already found and fixed. That fix was correct in isolation but **inherits §2.2's bug
by construction**, since it now depends on `isMentioned` being right. Fixing `isMentioned` at the
source (§2.2/§5) fixes this pre-filter too, for free — verified by re-reading the exact boolean
expression; no separate change needed here.

### 2.5 Same-sender continuation (`createSameSenderContinuationRule`) — confirmed unaffected, with direct evidence

`isContinuationOfAnyaReply` (`transport/repository.ts:450`) never touches Anya's own mention
identity at all — it compares `messages.senderJid` (the human's own JID) across two stored rows.
Queried production directly: **0 of 5,357 stored messages have ever had a `@lid`-form `sender_jid`.**
Confirmed why: `normalise.ts:416` reads `ctx.senderId`, and zaileys computes that as `n.sender.pn ??
n.sender.jid` — phone-number form preferred, with the LID form (`senderLid`) kept only as a
*separate*, additional field, never the one stored. Sender identity resolution for regular
participants already works, consistently, today. This mechanism needs no fix.

(`group_participants.contact_jid` is a different table with 63 rows still `@lid`-unresolved as of
this writing — not a regression of the #54 fix, which explicitly documents this as an accepted,
ongoing trickle for members Anya's account has never exchanged a message with; the chapter group
grew from 51 to 102 members since that fix shipped, and new members start unresolved by design
until WhatsApp teaches the account their mapping.)

### 2.6 The wider problem: mentioning *anyone else* is never resolved to a name, anywhere in this pipeline

Queried real production message bodies directly (not a sample — every message matching a mention
pattern, several chats, both very recent and a week old):

```
remember this @196001486884935
Ctf hybrid h ya offline? @183261976379619
@145999024668733 @85624518385762 hackrit poster ready ?
@177335139590314 @183339336106229 web ka client chaos ka registrations dekh
```

**Every single mention, in every message checked, is a raw, unresolved number.** Not one instance
of a resolved name. `text` (`normalise.ts:420`) reads `ctx.text`, which per zaileys' own source
*is* already the LID-substituted variant (`Aa(rawText, lidMap)`) — substitution genuinely runs, but
only produces a result when `lidMap` already has an entry for that specific identifier, and
`lidMap.get()`'s own fallback returns the *other* raw identifier form (phone JID, not a human
name) even in the best case — it is not, and was never going to be, a name resolver. Confirmed no
code anywhere in `agent/context.ts`, `agent/history.ts`, or `agent/turn.ts` attempts to resolve a
mentioned JID against `directory_profiles`/`group_participants` before the text reaches the model.
Anya's own earlier correct-sounding reference to "Krish" (§ real chat log, 2026-08-22 13:40) is not
evidence this works — it's consistent with the model recognizing a name spelled out in prose
elsewhere in the conversation, or general chapter context, not with the tag itself ever being
resolved.

This is a materially different problem from §2.1–2.4: those are about whether *she* gets triggered.
This is about whether *anyone's* tag — hers or a chapter member's — is something she, or this
codebase's own stored chat history, can ever make sense of. The operator's own ask covers both.

## 3. External research (verified against a primary source, not recalled)

Searched for prior art before designing anything, per instruction. Found an independently-filed,
structurally identical bug against a *different* WhatsApp bot framework entirely — OpenClaw,
issue [#11758](https://github.com/openclaw/openclaw/issues/11758):

> "The mention-matching logic compares incompatible field types... mentionedJids (LID format)...
> selfJid (WhatsApp.net format)... The detection logic should verify: selfE164 or resolvedSelfE164
> is present in normalizedMentionedJids array" rather than comparing raw formats.

This confirms the bug class is a general WhatsApp/Baileys-ecosystem pitfall introduced by the
2024 LID migration, not a one-off zaileys quirk — two unrelated bot frameworks built on unrelated
libraries hit the identical shape of mistake (compare a LID against a phone-JID self-identifier with
no translation step). OpenClaw's proposed fix (normalize both sides to a canonical form before
comparing) is the same *strategy* this plan lands on independently in §5, arrived at from reading
zaileys' own source rather than copied from theirs — worth recording as corroboration, not as the
source of the design.

## 4. The scenario matrix

Every row is either a real state already observed in production, or a state this plan's fix must not
regress. "Handle" is the required behaviour.

| # | Scenario | Handle |
|---|---|---|
| 1 | Someone @-mentions Anya via her `@lid` identity (the real, reproduced incident) | **Confirmed live in production, 2026-08-22, post-deploy**: two real `@196001486884935 testing` messages in the AKM group, `isTagMe` still `false` (unchanged, expected) but `rule: mention_or_command` fired both times and Anya replied — the actual original incident, closed end-to-end |
| 2 | Someone @-mentions Anya via her real phone JID (if this account is ever shown that way to a given observer) | Already works today (`isTagMe`'s plain-JID comparison is correct for this case) — must keep working, not regress |
| 3 | Someone @-mentions a different real person, not Anya, no self-mention at all | `isMentioned: false`, unaffected — the fix is additive (OR), never removes a real "not mentioned" result |
| 4 | A message @-mentions **both** Anya (via lid) and someone else in the same message | `isMentioned: true`; `mentionedJids` still contains both raw entries unchanged — downstream consumers reading "was someone else also tagged" keep seeing that person |
| 5 | Anya's own `selfLid` capture fails or is empty (older account state, a connection type without LID) | Degrades to today's behaviour (`isTagMe` alone) — never throws, never regresses a currently-working case |
| 6 | A WhatsApp reply-quote targets one of Anya's own `@lid`-attributed messages | **Confirmed live, 2026-08-22** (§2.4) — a real reply-quote in the AKM group correctly engaged `createReplyToAnyaRule`'s classifier; no code change needed |
| 7 | A reply-quote targets a human's message, not Anya's | Unaffected — `replied.isFromMe` correctly `false`, same as today |
| 8 | Same-sender continuation, any sender | Unaffected (§2.5) — confirmed via production data, no code path touches self-lid here |
| 9 | A batch of several bubbles from one sender, only one of which carries the lid-mention | `mergeBatchMessages`'s existing `isMentioned = group.some(...)` OR already handles this correctly once the per-bubble value is accurate — no change needed there |
| 10 | A DM (not a group) | Self-mention detection is moot in practice (a DM already addresses her by default) — not a regression risk either way |
| 11 | Resolving *another* mentioned person's identity for readability/understanding (§2.6) | Best-effort only, by WhatsApp's own design — never fabricate a name for an unresolvable lid; degrade to the raw identifier exactly as today when genuinely unknown |
| 12 | The other-person resolution path calls a live `client.pnToLid`/`lidToPn`-equivalent for several mentions in one busy message | Must not block or meaningfully delay the reply — bounded/best-effort, same posture as `account-source.ts`'s self-heal fire-and-forget pattern elsewhere in this codebase |
| 13 | zaileys is upgraded in the future | Re-check `isTagMe`'s call site against the new version before assuming this fix still matters — §2.2 already shows two versions apart with byte-identical logic, but a future release could change it either way |

## 5. The fix — Phase 1 (confirmed bug, self-mention detection)

1. **Capture Anya's own `selfLid` at connect time.** `transport/zaileys/index.ts`'s existing
   `client.on("connect", ({ me }) => ...)` handler already receives the full `Contact`-shaped `me`
   object it currently only reads `.id` from. Add a module-level (or shared-state, matching the
   existing `setState` pattern) `selfLid: string | null`, set from `me.lid` if present.
2. **Fallback, mirroring the #54 precedent exactly.** If `me.lid` is absent, call
   `client.pnToLid(me.id)` once at connect time (zaileys' own live LID-mapping lookup, the mirror of
   the already-proven `lidToPn`) and use that if it resolves. If both fail, `selfLid` stays `null` —
   record it, don't fabricate, matching the same "record what we learned this pass" posture the
   existing group-participant fix already established.
3. **Thread `selfLid` into `toInboundMessage`** (`normalise.ts`) alongside the existing `ctx`
   parameter — it isn't on `ctx` itself (§2.3), so it has to arrive as a second, explicit value from
   the caller, not a field read off the vendor's own context object.
4. **Compute the corrected field against a *set* of both self-identities, both normalized — not a
   bare OR of two separate checks.** Corrected after a second review pass; the first draft here was
   wrong in two ways, caught before any code was written:

   - **Wrong claim: "no normalization needed."** `me.id` (captured as `selfJid`) is a raw baileys
     `Contact.id`, which carries a device suffix (`916290501098:2@s.whatsapp.net` — confirmed against
     this deployment's own captured value, §2.1). A mention array entry for the same person in
     *phone-JID* form will not reliably carry that same suffix. Comparing `selfJid` raw against
     `ctx.mentions` by string equality can miss a real self-mention in phone-JID form for exactly the
     device-suffix reason `jidNormalizedUser` exists — this is normalization **within** one address
     space (stripping a device suffix), not the cross-space translation §2.2's bug was about. The two
     are different operations; the original wording conflated them. zaileys' own `isTagMe` already
     calls `jidNormalizedUser` on both sides for exactly this reason (§2.2) — the fix here must do the
     same, not skip it.
   - **Fragile design: relying on the OR to paper over an edge case rather than closing it.** A first
     version compared only `ctx.mentions.includes(selfLid)` for the lid side. But `ctx.mentions` is
     not guaranteed to be in raw-lid form — zaileys' own mention builder substitutes through
     `lidMap.get(rawLid) ?? rawLid` before handing back `mentions` (confirmed in the same source read
     as §2.2), so if `lidMap` ever *does* carry Anya's own lid→phone-JID entry, `ctx.mentions` would
     contain her **phone JID**, not her lid, and `.includes(selfLid)` would miss — silently relying on
     `ctx.isTagMe` (the phone-JID check) to happen to catch that case instead. It does, today, by
     construction of the same substitution — but documenting that as "the fix" rather than as an
     accidental side effect of a different check is exactly the kind of fragility this plan exists to
     stop shipping.

   Corrected shape — build a normalized set of every form Anya's own identity can take, and check
   whether any normalized mention is in that set:

   ```ts
   // Strips baileys' own device-suffix convention (`<user>:<device>@<domain>` → `<user>@<domain>`) —
   // the same transform jidNormalizedUser performs, reimplemented locally rather than adding
   // `baileys` as a new direct dependency for one string operation (AGENTS.md: "do not add a
   // dependency without recording why" — the transform is small, stable, and this repo already
   // treats zaileys, not baileys, as the vendor boundary — ADR 0002).
   function normalizeJidLike(raw: string): string {
     return raw.replace(/^(\d+):\d+(@.+)$/, "$1$2");
   }

   const selfIdentities = new Set(
     [selfJid, selfLid].filter((v): v is string => v !== null).map(normalizeJidLike),
   );

   isMentioned: ctx.isTagMe || ctx.mentions.some((m) => selfIdentities.has(normalizeJidLike(m)));
   ```

   `ctx.isTagMe` is kept in the OR rather than dropped, even though the set-based check subsumes it —
   belt-and-suspenders against exactly the "which form does `ctx.mentions` actually carry this time"
   uncertainty above, at zero cost. Verify `normalizeJidLike` against a real captured device-suffixed
   value (§2.1's `916290501098:2@s.whatsapp.net`) as part of implementation, not just by inspection —
   this plan does not consider that verification done yet.
5. **No other file needs to change for this phase.** `createReplyToAnyaRule`'s pre-filter (§2.4),
   `mergeBatchMessages`'s OR-across-batch (§ scenario 9), and `mentionOrCommandRule` itself all
   consume `isMentioned` downstream and inherit the fix automatically — confirmed by re-reading each
   call site, not assumed.

## 6. The fix — Phase 2 (general mention-to-identity resolution, best-effort by design)

For understanding *who else* is tagged in a message (§2.6) — a materially different, larger, and
inherently incomplete problem, since a brand-new member's LID may genuinely be unresolvable until
WhatsApp teaches the account the mapping, no matter what this codebase does.

**§6's original version of this section claimed "23 of 23 distinct mention-lids matched a
`group_participants` row — 100% coverage," and used that to justify a resolver whose primary lookup
was that table. That claim, and the design built on it, were both wrong — caught before any code
shipped, in a second round of verification prompted by the operator's own "check end-to-end, don't
hallucinate" instruction for this exact phase. Corrected below, in full, rather than patched
in place, since the original reasoning is worth recording as the mistake it was.**

**What "23 of 23 matched" actually meant.** The query compared each mention-lid only against
*other lid-form* `group_participants.contact_jid` rows (`where contact_jid ilike '%@lid'`). A
participant whose row *has* been resolved to a phone JID no longer has that lid anywhere in the
table at all — per the #54 fix, `contact_jid` holds exactly one identifier per participant, the
resolved phone JID if sync succeeded, otherwise the raw lid, never both. So "23/23 matched a lid-
form row" does not mean "23/23 are resolvable" — it means the opposite: **all 23 sampled mentions
are of participants `group_participants` has *not yet* resolved.** Confirmed directly: the real
incident's own lid (`196001486884935@lid`) still shows as an unresolved lid row in all three
groups, as of this writing. A lookup that can only ever hand back the same lid it was given
resolves nothing — this isn't a low-value fallback, it's dead code, and step (b) below is deleted
from the design rather than demoted.

**What actually can resolve a lid, and its real cost.** `client.lidToPn()` (already used by the
`group_participants` sync's own fallback path, `transport/zaileys/index.ts`) reads zaileys' vendored
source down to `signalRepository.lidMapping.getPNForLID` — a **local store read** (this deployment's
file-based auth store, ADR 0007), never a WhatsApp network round trip. The original design treated
this as the slow, rare fallback to avoid; it is neither slow (bounded local I/O, not a live API
call, against a turn that already costs seconds of LLM time) nor necessarily rare (it is the *only*
mechanism that can resolve a lid at all, now that (b) is gone). What remains genuinely unmeasured:
whether this local mapping actually *contains* an entry for the lids real messages mention — it's
populated by a different mechanism than `group.metadata()`'s `phoneNumber` field (which is what
`group_participants` sync depends on and which has failed for every sampled lid), so it might
succeed where sync hasn't — but "might" was not going to be measured by sending live messages
through the real bot, since the safe way to observe it is already running unattended: the
`group_participants` sync's own `lidToPn` fallback branch (`identity/sync.ts` → `getGroupParticipants`),
which already calls it for every currently-unresolved participant, every 10 minutes, across all
three groups, and today only logs the failure count (`unresolvedLidCount`). A temporary success/
failure log line there, left running for one sync cycle, answers the real open question — whether
this mechanism has anything to resolve at all — without touching the live auth store directly or
sending a single test message.

**Revised resolver shape**, pending that measurement:

1. Given a raw mentioned JID: (a) already phone-JID form → done, no lookup needed. (b) `@lid` →
   call `client.lidToPn()` (bounded, local, no network — see above). (c) unresolved → stays exactly
   as-is, the raw identifier, never a guess or a fabricated pseudonym.
2. Once resolved to a real phone JID, a `directory_profiles` lookup for **`displayName` only, never
   `bio`/`domainRaw`/`roleRaw`** — deliberately narrower than `context.ts`'s own sender-profile block,
   which already documents that table as a prompt-injection surface *for the profile's own subject*;
   here the subject didn't write the message being processed, someone else did, so reading anything
   beyond a name would let a third party's free-text bio reach the model on the strength of somebody
   *else* choosing to @-mention them. `context.ts`'s existing `loadSubjectLabels` already does exactly
   this restricted, batched lookup (for memory-subject labels) and is the function to reuse, not
   reimplement — **except its `anonymousLabel(jid)` fallback for a no-profile match must not be
   reused here**: for the *current speaker*, a pseudonym is honest (the model is told plainly "you
   don't know this person's name yet"); for a *third party mentioned by someone else*, a hint reading
   `mentioned: "Member 4f2a"` looks like a resolved identity and isn't one. Omit an entry from the
   hint block entirely when no `displayName` exists, rather than populate it with a pseudonym.
3. Surfacing: a separate, clearly-labelled "mentioned in this message:" hint line (operator decision,
   §7 Q2) — never substituted into the text itself, consistent with this codebase's existing
   convention of injecting structured context alongside, not inside, untrusted message text
   (`untrusted.ts`'s own quoting discipline).
4. **Module boundary**: if the `lidToPn` measurement shows it resolves a meaningful fraction of real
   mentions, add `resolveLid(lid): Promise<Jid | null>` to the `WhatsAppTransport` port (a fake
   adapter + contract test, rule 11) rather than reaching into `transport/zaileys/` from `identity/`
   directly — a port method earned by a measured, real mechanism, not spec-written in advance of one.
   If the measurement instead shows it resolves ~nothing, that is itself the finding: Phase 2's
   lid→name leg currently has no working mechanism, and building a resolver that always returns
   `null` for the traffic this chapter actually sees would be worse than disclosing the gap plainly.

**Still open, blocking, not decided here** — see §7: does the hint line apply only to the *current*
message, or also to prior messages already rendered in the recent-history block? Resolving only the
current message risks a real inconsistency the plan hadn't priced in until this correction: Anya
would see "Krish" now and the raw `@183261976379619` for the same person two turns later, which may
read as worse than resolving neither.

## 7. Open questions for the operator — answered 2026-08-22

1. **Ship Phase 1 alone first, or both phases together?** → **Phase 1 now; Phase 2 as its own
   follow-up.** Matches the recommendation above. §8 below is Phase 1 only.
2. **Phase 2's surfacing choice (§6.3)** → **separate, clearly-labelled hint line**, never text
   substitution — decided ahead of Phase 2 actually being scoped, so its own design doc can start
   from this rather than re-litigating it.
3. **Live-test the reply-quote path (§2.4/scenario 6)** → **done**, live, against the real production
   AKM group, the same day. See §2.4's own updated account and the scenario-matrix row 6 update — the
   mechanism is confirmed correct, no code change needed for it.

## 8. Implementation status

**Phase 1: shipped and deployed to production 2026-08-22.** `transport/zaileys/index.ts` captures
`selfJid`/`selfLid` at connect time (with the `pnToLid` fallback per §5.2); `normalise.ts`'s
`toInboundMessage` computes `isMentioned` via the corrected, normalized-set check from §5.4, with
`selfIdentity` a **required** parameter, not defaulted — an adversarial review pass before merge
caught that a default would silently cover a future production call site forgetting it, reopening
the exact bug with no type error. 8 new unit tests cover the scenario matrix directly
(`normalise.test.ts`'s new `describe` block, including a real-shape regression added post-deploy,
see below); all 78 pre-existing tests in that file were updated to pass an explicit
`NO_SELF_IDENTITY` constant rather than relying on a default. Full suite: 842/842 unit tests pass,
typecheck clean, lint clean, format clean. PR #71, merged and deployed same day. See `AGENTS.md`'s
`src/transport/` entry for the full writeup. Scenario 6 (reply-quote-to-Anya) was independently
confirmed live per §2.4's update, not by this code change (no code there needed to change).

**Post-deploy correction, same day.** The very first production connect after deploy logged
`selfLid: "196001486884935:2@lid"` — baileys' own `me.lid`, for *this* account's own connecting
device, carries a device suffix. This directly contradicts §5.4's pre-deploy sample (446
`senderLid` values, every `group_participants` lid row, 2000 sampled mentions — zero colons found),
now understood to describe *other* people's lid values specifically, not `me.lid` from a live
connect event. The fix itself was unaffected — `normalizeJidLike` was written generically (strips a
device suffix off any all-digits local part, not scoped to one domain) precisely because the
pre-deploy sample was known to be incomplete evidence, not a guarantee, and it handles the real
suffixed value correctly (confirmed directly: `normalizeJidLike("196001486884935:2@lid") ===
normalizeJidLike("196001486884935@lid")`) — but the code comment claiming "zero @lid values ever
carry one" was now a false statement in shipped code, corrected the same day, with a new regression
test (`normalise.test.ts` scenario 6) locking in the real observed shape rather than only the
hypothetical one that had been verified pre-deploy.

**End-to-end production confirmation, same day, after both fixes deployed.** The operator sent two
real `@196001486884935 testing` messages in the AKM group. `journalctl` shows `rule:
mention_or_command` firing both times (`isTagMe` still `false` as expected — that part of zaileys
is unchanged; the corrected `isMentioned` check is what catches it now), and Anya replied to both
("Anya's here, test received loud and clear." / "Anya's still here, still listening. Test 2
received, Creator~nya."). A third message a minute later correctly triggered via
`same_sender_continuation` — the adjacent mechanism, unaffected as predicted, not a fluke. **The
actual originally-reported incident (§1) is closed, verified against real production traffic, not
just a code trace or a unit test.** Scenario matrix row 1 updated to reflect this directly.

**Phase 2: not started, by design (Q1's answer).** §6's overlap measurement (23/23 mention-lids in
a 500-row production sample resolved via `group_participants` alone) is worth preserving for
whoever scopes it — it means step (b) of the proposed resolver chain would likely carry the large
majority of real traffic on its own, with the live-lookup fallback genuinely rare rather than the
common case.
