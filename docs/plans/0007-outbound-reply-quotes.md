# Plan 0007 — Outbound reply-quotes

Anya reads WhatsApp reply-quotes and cannot write them. This plan closes that. The interesting part
was never the API call — first it looked like the four fields a `WAMessageKey` needs and the one
this codebase doesn't store (§2); two adversarial reviews later it turned out to also be a message
id this codebase stores in a form that can never be reversed, a vendor call that throws before
reaching the network, and a forged-authorship path nobody had asked about. See §8 for where that
leaves the actual code.

## 1. Origin

Asked directly, 2026-08-21, while the first real deployment was going live: *"Can Anya reply to
someone? Like proper WhatsApp reply."* Answer at the time: no. `SendOptions.replyToId` exists on the
port, the zaileys adapter deliberately does not wire it, and no caller passes it.

The motivating case is a 51-person chapter group, where an unquoted reply to a message twenty
messages back is ambiguous to everyone reading — including the person being answered.

## 2. Verified internal state (read from code, not assumed from docs)

- **The vendor supports it.** zaileys 4.8.5 exposes
  `reply(quoted: WAMessage | WAMessageKey): MessageBuilder<State>`
  (`node_modules/zaileys/dist/builder/builder.d.ts:52`), with `quoted` carried on builder state.
- **The key shape.** baileys `7.0.0-rc14` `proto.IMessageKey` is
  `{ remoteJid?, fromMe?, id?, participant? }` — every field optional at the type level, which is
  not the same as optional at the protocol level (see 5.2).
- **The port already has the field, unwired.** `SendOptions.replyToId?: string`
  (`src/transport/types.ts:316`). `src/transport/zaileys/index.ts:343` states why:
  > `options.replyToId` is accepted by the port for future callers but not wired here — zaileys'
  > `reply()` needs a full `WAMessageKey` (id + remoteJid + fromMe), which a bare message-id string
  > cannot reconstruct, and this phase's echo scaffold never quotes a reply.

  `mentions` on the same builder *is* wired. A grep for callers passing `replyToId` returns nothing,
  so wiring the adapter alone changes no behaviour.
- **Three of the four key fields are stored — for OUTBOUND rows only. FATAL for inbound, found in
  review, 2026-08-21.** `messages` holds `chatId` → `remoteJid`, `providerMessageId` → `id`,
  `senderJid`, plus `isGroup`, `retractedAt`, `sourceVendor`, and the lookup is already indexed
  (`uniqueIndex("messages_chat_provider_key").on(chatId, providerMessageId)`). But for an
  **inbound** row, `providerMessageId` is `ctx.uniqueId` (`normalise.ts:414`) — a double
  FNV-1a-32 hash over `remoteJid|id|fromMe` (`unique-id.ts:55-59`), computed specifically because
  it *cannot* be reversed back into the real WhatsApp id. `transport/types.ts:253` says so in
  writing, as the reason `readReceiptKey` exists as a separate field — a warning this plan's
  author read while writing `SendOptions` and did not connect to this table. So `id` is a value no
  recipient's client can resolve for any human message; only outbound rows (`SendResult` supplies
  a real id) are actually addressable by this lookup. A row-driven resolver cannot address an
  inbound message at all; the real key has to be persisted at the point it is received, or
  resolved live from the transport's own store, neither of which existed when this plan was
  written.
- **There is no direction column**, but direction is derivable: `recordOutboundMessage` writes
  `senderJid: ANYA_CONTACT_JID`, so `fromMe === (senderJid === ANYA_CONTACT_JID)`.
- **The fourth field is the problem.** `ANYA_CONTACT_JID` is `"anya@s.whatsapp.net"`
  (`src/transport/repository.ts:32`) — a *synthetic sentinel*, not her real JID. So for a group quote
  of one of her **own** messages, `participant` cannot come from the table at all. The real value
  (`916290501098:2@s.whatsapp.net` on the current deployment) is known only to the live transport.
- **`providerMessageId` is nullable**, so some rows are structurally unquotable.
- **Capabilities are declared as flags, never thrown.** `TransportCapabilities` carries ten booleans
  and `agents/conventions/vendor-adapters.md` rule 4 requires callers to check the flag rather than
  assume — so this needs an eleventh, and the mock must set it too.
- **The mock already models the inbound half.** `MockTransportSeed.replyTo` plus the REPL's
  `:reply <N>` / `:reply a<N>` commands, which the continuation rules key off.
- **Contract tests are the gate — and this plan's own claim about them turned out to be false as
  shipped.** `agents/workflows/testing.md`: one shared suite per port that *every* adapter must
  pass unmodified — same normalised output, same error taxonomy. Section 4 row 13 below claimed an
  adapter "must implement the flag and record the quote, or the contract suite fails." Reviewed
  2026-08-21: the implementation added zero assertions to `transport.contract.ts`, only
  per-adapter unit tests that never call `send()` with `replyTo` — so the suite could not have
  failed regardless of what an adapter did. One assertion there, calling `send(chat, 'x',
  {replyTo})` under a real `pnpm test:live`, would have caught the fatal bug below on the first
  run.

## 3. External research (verified against installed sources, not recalled)

- ~~`builder.reply()` accepts a full `WAMessage` *or* a bare `WAMessageKey`. Passing the key
  avoids refetching the original message.~~ **False at runtime, filed under a heading claiming it
  was verified — it was verified against the *type*, not the behaviour, and nobody re-checked
  before either PR landed.** Confirmed by running baileys 7.0.0-rc14 directly: zaileys' `reply()`
  is `let t = "key" in e && e.key != null; this.internal.quoted = t ? e : {key: e}` — a bare key
  becomes `{key: ...}` with **no `message` property at all**. That value reaches baileys'
  `generateWAMessage` untouched (zaileys' own `then()` forwards it as
  `sendMessage(jid, content, {quoted})`, and baileys does no hydration on the way in), which calls
  `normalizeMessageContent(undefined)` → `undefined`, then indexes into it —
  `TypeError: Cannot read properties of undefined (reading 'undefined')`. **Every quoted send
  throws before a single byte reaches the network.** zaileys' own call sites never hit this: they
  pass `.reply(t.message())`, a full `WAMessage` object, and a bare-key `reply()` is untested
  vendor code. The plan's own next sentence explains why the fix is not "just build a full
  message": this codebase stores a redacted `rawPayload`, not a reconstructable `WAMessage`, so
  quoted content for the send path has to come from zaileys' own in-memory store (see the
  `providerMessageId` finding above for why that store is also usually empty) — or the message has
  to be hydrated some other way before `reply()` is called.
- In group chats WhatsApp identifies the quoted author by `participant`. A key with `remoteJid` +
  `id` + `fromMe` but no `participant` is accepted by the type but is the documented cause of a
  quote rendering as an empty stub on recipients' clients.
- `fromMe` must be correct, not merely present: a quote of someone else's message marked
  `fromMe: true` resolves to the wrong message or none.

## 4. The scenario matrix

Every row is a real state this deployment can reach. "Handle" is the required behaviour, not a
suggestion.

| # | Scenario | Handle |
|---|---|---|
| 1 | Best case: quote a recent human message in a group | ~~key from `(chatId, providerMessageId, senderJid)`, `fromMe: false`~~ — **cannot work as designed.** `providerMessageId` on an inbound row is a one-way hash, not the real WhatsApp id (see §2). This is the case row 13's missing contract test would have caught first. |
| 2 | `providerMessageId IS NULL` | unquotable — send unquoted, log at debug |
| 3 | Target is `retractedAt IS NOT NULL` | never quote a retracted message; send unquoted |
| 4 | Target id from another chat | always scope the lookup by `chatId`; the unique index is composite for this reason |
| 5 | Group quote of **her own** message | `participant` must be the live `selfJid`, which the table does not hold — thread it from transport state |
| 6 | **`senderJid` is an unresolved `@lid` pseudonym** | ~~today 63/63 participants are unresolved~~ — **retired 2026-08-21** by the `Contact.phoneNumber` fix (#54): every participant now resolves to a real phone JID. Still handled, because rare is not impossible — a `@lid` author is treated as unquotable rather than sent as a malformed key |
| 7 | Very old target message | attempt it; a stub-rendered quote is acceptable degradation, not an error |
| 8 | Target predates a re-pair (new session) | same as 7 — attempt, never crash |
| 9 | Multi-bubble reply (`[[break]]`) | quote on the **first** bubble only; quoting every bubble is spam |
| 10 | Proactive automation post | never quotes — `sourceVendor: "automation"` already distinguishes these |
| 11 | Debounced batch of N human messages | quote the **last** message of the batch, matching `mergeBatchMessages`' own choice of `last` |
| 12 | DM | quoting is noise in a two-party chat — off by default (see 6) |
| 13 | Mock transport | must implement the flag and record the quote, or the contract suite fails |
| 14 | Adapter reports `replyQuotes: false` | caller checks the flag and sends unquoted; never a throw |
| 15 | `reply()` throws at send time | ~~fall back to an unquoted send~~ ~~this was wrong, corrected during stage 3: the throw IS the send, so retrying risks a double-send~~ — **that "correction" was ALSO wrong, found in a second review.** The dominant throw is `TypeError`, thrown inside `generateWAMessage` **before** `relayMessage` — no bytes leave the process, so an unquoted retry there cannot double-send. The premise "the throw is the send" was never verified against the actual call stack. The right fix is not "always retry" either: zaileys collapses that pre-network `TypeError` and a genuine mid-relay rejection into the same string (`"socket sendMessage rejected"`), so a *blind* retry on that string still cannot tell them apart. Correct shape: inspect the wrapped `cause` (a `TypeError` vs. a real vendor rejection are distinguishable that way), or validate the key is complete and hydratable **before** calling `reply()` at all, so the pre-network failure mode is prevented rather than caught. |
| 16 | `ANYA_DRY_RUN=true` | `dryRun: would reply` must name the quote target id, or dry-run stops being a faithful preview |
| 17 | Sticker reply | `sticker` is already a distinct outbound path; out of scope, flag explicitly |
| 18 | Quoted target is media (image/poll, no text) | quoting works by key regardless of the target's content type |
| 19 | **Forged authorship — NEW, security, found in review 2026-08-21** | zaileys resolves an inbound reply-quote from the wire (`contextInfo.participant` / `contextInfo.quotedMessage`) whenever its own message store misses, which is the common case: this codebase's `createClient` passes no store, so zaileys uses its empty-on-restart in-memory default. Both `isFromMe` and the quoted text are then attacker-controlled — a sender can forge "Anya said X" with no @mention and no command, which is the entire authentication `createReplyToAnyaRule` relies on for that trigger. Not exploitable on the current deployment (`ANYA_CONTINUATION_ENABLED` is unset → default off), but stage 1 (already merged, see §8) is the first thing to *render* a forged quote to the model as fact, and this plan never considered it. Fix belongs in the resolver, not the render: resolve against the `messages` table (which records genuine authorship) rather than trusting the wire, or stop deriving `isFromMe` from it |
| 20 | **Escaping bypass — NEW, found in review** | `quoted()` (stage 1's escaping) rewrites only the two ASCII brackets. A quoted message containing the persona's own privileged instruction prefix (`"IMPORTANT -- ..."`, defined in the character file), or a unicode bracket lookalike (fullwidth `［］`, `⁅⁆`, `⟦⟧`, `【】`, `❨❩`), passes through unchanged and can still forge a block boundary or a system-looking instruction. The guard test asserting immunity was checking that two characters were rewritten, not that forgery was prevented — a vacuous pass |
| 21 | **`fromMe`/`participant` mishandled in both directions — NEW, found in review** | The shipped `resolveQuoteTarget` discards `fromMe` for every DM regardless of author, so quoting Anya's *own* DM message is misattributed to the peer and renders as an unresolvable stub on their client. Separately, the `selfJid` capture added to make group-self-quotes work is measured dead code: baileys resolves `fromMe: true` to the connected identity on its own, discarding any `participant` supplied alongside it — so the "wait for a connect event before quoting" guard needlessly refuses quotes that would have worked with no `participant` at all. `fromMe` needs to be a first-class field on `QuoteTarget`, not inferred from `authorJid === null` |
| 22 | **A human's own delete-for-everyone — NEW, found in review** | `retractedAt` (scenario 3's guard) is set only when Anya retracts her own message via `[[retract]]` (`handle-message.ts:920` is its only caller). The inbound delete-for-everyone path (`handle-delete.ts`) tombstones memories but never touches `messages.retractedAt`, and the row's `body` is deliberately kept (`schema.ts:470`). So a human's own withdrawn message — a leaked phone number, a wrong figure — is fully quotable and re-surfaces exactly what WhatsApp already removed from every client. This resolver has no signal it could read; the fix is in `handleDeletedMessage`, not here |

## 4b. Reactions — the same feature, discovered late

Asked for alongside the outbound half, 2026-08-21: *"she can also react to other people msgs… depending upon
humor or need like stickers and all but meaningful"*. It belongs in this plan rather than its own,
because it turned out to share the entire foundation:

- zaileys exposes `reactToMessage(socket, key: WAMessageKey, emoji: string)`
  (`dist/builder/mutations.d.ts:12`) — the **same key** `reply()` needs, so
  `resolveQuoteTarget` serves both and is why stage 2 is named for neither.
- **Inbound reactions are dropped entirely.** Nothing reaction-shaped exists in
  `src/transport/` or `src/db/schema.ts`, so she cannot see a reaction either — the
  gap is symmetrical with the reply-quote one.
- Every row of the section 4 matrix applies unchanged, plus: never react to a
  retracted message (it drags attention back to something withdrawn), and never
  react twice to the same message.

Decided with the operator: reactions are **model-decided**, not rule-driven — a tool she may
choose to call, governed by the persona layer with a mechanical assertion in the persona suite,
rather than a threshold in `.env`. And a reaction does **not** count against
`ANYA_MAX_PROACTIVE_PER_DAY`: a cap that silences her because she reacted three times is the wrong
trade. Reactions get their own cooldown instead.

## 5. Open questions for the operator

### 5.1 When should she quote? — **resolved 2026-08-21: model-decided**

The mechanism is easy; the policy is the whole feature. A bot that quotes every message reads as
robotic, and one that never quotes is the status quo. The operator chose **model-decided** — she
quotes when she judges it adds clarity, the same way she chooses a sticker. Candidates considered:

- **Deterministic distance rule.** Quote when ≥N messages have arrived in the chat since the message
  being answered. Cheap, predictable, testable, no model call.
- **Reciprocal.** Quote only when the human quoted her first.
- **Model-decided.** Let the persona layer choose. Most natural, least predictable, and needs a
  prompt contract plus an assertion in the persona suite.

### 5.2 Does `participant` need the real self JID threaded through, or a `direction` column added? —
**superseded: neither, as originally scoped**

The premise was wrong. Deriving `fromMe` from the sentinel does *not* "just work" — the shipped
version discards it for every DM (scenario 21), and threading `selfJid` through for the group case
turned out to be dead code, because baileys resolves `fromMe: true` to its own connected identity
regardless of what `participant` says. The real question is narrower than this section assumed:
`fromMe` needs to be a first-class field callers can set correctly per scenario, not something
inferred from whether `authorJid` happens to be `null`. Whether that lives on `QuoteTarget` or is
computed fresh in the adapter is still open, but "thread the self JID down" is not, by itself, the
answer.

### 5.3 Group-only, or DMs too?

### 5.4 Does the quoting policy warrant an ADR, or is this plan enough?

### 5.5 How does the real WhatsApp message id get persisted for an inbound row?

Not an open question in the original sense — a required decision, since §2's `providerMessageId`
finding means the feature cannot ship without one. Two shapes: capture the real id at the point a
message is normalised and add a column for it (the real id already reaches `normalise.ts` — see
`extractReadReceiptKey`'s own use of it — it is just discarded before the row is written); or
resolve quoted content live from zaileys' own store at send time, which needs the client
configured with a real store in the first place (today `createClient` passes none). The first is a
schema change with a backfill question for existing rows; the second removes the DB from this
path entirely but depends on store retention across restarts, which is exactly the property that
made stage-1's `@lid`-era store misses the common case for reply resolution.


## 6. Explicitly not building

- Sticker quotes (scenario 17).
- Editing a sent quote.
- Quoting a message Anya did not record (nothing outside `messages` is addressable).
- Reply-quotes in the automation/proactive path (scenario 10).

## 7. Implementation order — superseded by §8

Original plan: steps 1–5 mechanical, step 6 (the 5.1 policy) last. Steps 1–2 shipped clean (the
capability flags, and `resolveQuoteTarget`'s scenario-matrix logic for *deciding whether* a row is
addressable). Step 4 — wiring `builder.reply(key)` — is where the plan's unverified premises
(§2's hash-id claim, §3's runtime claim) turned into a genuinely broken send path. §8 below is the
real state and the real next steps.

## 8. Status (2026-08-22) — rebuilt against every blocking finding; forged authorship remains

Stages 1–3 were built, all gates green (781, then 797 tests), and reviewed twice. **Verdict both
times: do not merge.** The gates were real and did not matter, because nothing in the test suite
ever called `send()` with a populated `replyTo` — see §2's corrected contract-test bullet. That gap
is now closed — see below — and it is the recorded lesson worth keeping regardless: a green suite
proves the code you tested, and nothing tells you what you didn't.

**Fixed, 2026-08-22 (`5b3e91e`):**
- **Scenario 1 / §2** — added `messages.quote_key`, a real WhatsApp message key persisted at
  ingestion (reusing `readReceiptKey`'s own extraction, which already computed this for read
  receipts and was simply never persisted). Outbound rows get one too, from `SendResult`.
- **Scenario 15 / §3** — `toQuotedMessage` (replacing `toWaMessageKey`) always hydrates a minimal
  `{conversation: text}` stub alongside the key, which is what `generateWAMessageFromContent`
  actually needed to not throw — not a reconstructed `WAMessage`, just a valid content-type key.
- **Scenario 21 / §5.2** — `fromMe` is now a first-class `QuoteTarget` field, not inferred from
  `authorJid === null`. The `selfJid` capture is removed entirely: confirmed dead code by reading
  baileys' `messages-send.js` directly — `userJid` there is `authState.creds.me.id`, read fresh
  off the live connection, never supplied by a caller.
- **Scenario 20** — `quoted()` now also neutralises five unicode bracket lookalikes and this
  codebase's own privileged `"IMPORTANT —"` marker, verified against a script (benign uses of the
  bare word are untouched) before the tests were written.
- **Scenario 22** — `handle-delete.ts` now calls `markRetracted` for a human's own
  delete-for-everyone, reusing the admin-delete guard already computed there rather than
  re-deriving it.
- **The missing contract-test assertion** — `transport.contract.ts` gained one assertion, gated on
  `replyQuotes` + an optional `quoteTarget`: call `send()` with a populated `replyTo`, assert no
  throw. Wired into `mock.test.ts` (fabricated target — correct there, nothing validates it against
  a real message) and `zaileys.contract.live.test.ts` (a target built from a message actually sent
  during that same live run). Verified empirically to be a real assertion, not a no-op: flipping the
  mock's capability to `false` skips it correctly; injecting a real failure into `send()` fails it.

**Fixed 2026-08-23 — scenario 19, forged authorship.** zaileys resolves an inbound reply-quote from
the wire (`contextInfo.participant`/`quotedMessage`) whenever its own message store misses, which is
the common case on this deployment (`createClient` configures no store). Both `isFromMe` and the
quoted text are then attacker-controlled.

The architecture concern that deferred this — giving a transport-layer function a DB dependency it
didn't have — turned out to have a clean resolution that avoids the trade entirely: `normalise.ts`
stays pure. `extractRepliedToAccessor` now additionally extracts `quoteKey`, the *quoted* message's
own real, vendor-neutral key (reusing `extractReadReceiptKey` as-is against the resolved context,
which is `MessageContext`-shaped like any other and already exposes the same `.message()` method) —
this is still just a claim, the id the sender says it's quoting, computed from the same wire data as
before. The actual verification — correlating that id against `messages.quoteKey` to answer from
what this codebase itself recorded — lives one layer up, in `transport/repository.ts`'s new
`resolveGenuineReplyAuthorship(db, chatId, quoteKey)`, which already had DB access. No matching row
(an unrecorded target, or a genuinely fabricated id) resolves to `null` — fail-closed, never a
fallback to trusting the wire.

Two call sites needed it, not one, and finding the second was the point of not treating the fix as
done after the first: `agent/triggers.ts`'s `createReplyToAnyaRule` is the trigger decision (a forged
claim must never fire the rule), but `agent/turn.ts`'s render path — `buildTurnPrompt`/
`buildRepliedToLine`, which states "one of Anya's own earlier messages" as fact to the model
*regardless of which trigger fired* — was the actual risk the plan's own §8 note called out ("the
first thing to render a forged quote to the model as fact"), and fixing only the rule would have left
it wide open the moment any other trigger (an @mention, a command) fired on a message that also
carried a forged self-quote. Both now verify before trusting `isFromMe: true`; an unconfirmed claim
degrades to "someone else's message" (text kept — it's still a real, if unverified, quote of
*something*, and already passes through `quoted()`'s escaping either way) rather than being dropped
or, worse, trusted. `transport/mock/index.ts`'s `repliedTo` accessor gained a matching `quoteKey` too,
so the fix stays exercisable end-to-end via `pnpm mock:whatsapp`, not just in unit tests.

Live-verified against real Postgres (`turn.live.test.ts`'s new
"reply-quote authorship verification (plan 0007 scenario 19)" describe block): a forged self-quote
with no matching `messages` row renders as "an earlier message from someone else in this chat," never
as Anya's own; a genuine self-quote renders using the row's own recorded text, not whatever copy the
wire carried.

The 5.1 policy (when she quotes) is unaffected by any of this and can land independently once
scenario 19 is resolved or explicitly accepted as a residual risk.
