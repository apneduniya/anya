# Plan 0007 — Outbound reply-quotes

Anya reads WhatsApp reply-quotes and cannot write them. This plan closes that, and the interesting
part is not the API call — it is the four fields a `WAMessageKey` needs and the one this codebase
does not store.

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
- **Three of the four key fields are already stored.** `messages` holds `chatId` → `remoteJid`,
  `providerMessageId` → `id`, `senderJid`, plus `isGroup`, `retractedAt`, `sourceVendor`. The
  lookup is already indexed: `uniqueIndex("messages_chat_provider_key").on(chatId, providerMessageId)`.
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
- **Contract tests are the gate.** `agents/workflows/testing.md`: one shared suite per port that
  *every* adapter must pass unmodified — same normalised output, same error taxonomy.

## 3. External research (verified against installed sources, not recalled)

- `builder.reply()` accepts a full `WAMessage` *or* a bare `WAMessageKey`. Passing the key avoids
  refetching the original message, which this codebase cannot do anyway — it stores a redacted
  `rawPayload`, not a reconstructable `WAMessage`.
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
| 1 | Best case: quote a recent human message in a group | key from `(chatId, providerMessageId, senderJid)`, `fromMe: false` |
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
| 15 | `reply()` throws at send time | ~~fall back to an unquoted send~~ — **this was wrong, corrected during stage 3.** The throw happens on `await builder`, which *is* the send, so a retry cannot distinguish "WhatsApp rejected the quote" from "the send succeeded and its response failed to parse" — and in the second case the retry delivers the message **twice**. A duplicate reply in a group of 51 is worse than an unquoted one. The fallback lives at **key-resolution** time instead, where it costs nothing and cannot double-send |
| 16 | `ANYA_DRY_RUN=true` | `dryRun: would reply` must name the quote target id, or dry-run stops being a faithful preview |
| 17 | Sticker reply | `sticker` is already a distinct outbound path; out of scope, flag explicitly |
| 18 | Quoted target is media (image/poll, no text) | quoting works by key regardless of the target's content type |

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

### 5.2 Does `participant` need the real self JID threaded through, or a `direction` column added?

Deriving `fromMe` from the sentinel works. `participant` for her own messages does not. Either the
transport passes `selfJid` down, or `messages` gains a real self-JID column. The first is smaller;
the second is honest about what the table means.

### 5.3 Group-only, or DMs too?

### 5.4 Does the quoting policy warrant an ADR, or is this plan enough?

## 6. Explicitly not building

- Sticker quotes (scenario 17).
- Editing a sent quote.
- Quoting a message Anya did not record (nothing outside `messages` is addressable).
- Reply-quotes in the automation/proactive path (scenario 10).

## 7. Implementation order

1. `TransportCapabilities.replyQuotes` + set it on both adapters. No behaviour change.
2. A key-reconstruction helper, unit-tested against every row of section 4. Pure function:
   `(row, selfJid) => WAMessageKey | null`, where `null` means unquotable.
3. Widen `SendOptions.replyToId` to carry what the helper needs, or keep the id and resolve inside
   the adapter. Decided by 5.2.
4. Wire `builder.reply(key)` in the zaileys adapter, with the scenario-15 fallback.
5. Mirror it in the mock, and extend the contract suite.
6. Only then: the policy from 5.1, behind whichever gate that decision implies.

Steps 1–5 are mechanical and independently verifiable. Step 6 is the one that changes what anyone
sees in a group.
