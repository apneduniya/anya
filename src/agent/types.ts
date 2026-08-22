/**
 * The port `src/index.ts` calls into — deliberately narrower than
 * rocky-proxy's own `AgentSession`, so the trigger-gate/composition-root
 * code depends on a small, stable shape rather than the full rocky-proxy
 * surface (`agents/conventions/vendor-adapters.md`'s "the adapter owns the
 * parse" idea, applied to a session instead of a vendor response).
 */
import type { CapabilityKey } from "../identity/capabilities.js";
import type { ChapterGroup } from "../identity/groups.js";
import type { InboundImage, InboundVoiceNote, Jid, RepliedToAccessor } from "../transport/types.js";
import type { StickerMood } from "./persona/stickers/manifest.js";

export interface AgentTurnInput {
  readonly senderJid: Jid;
  /** The vendor's push name for this sender (`InboundMessage.senderName`),
   * `null` if the vendor gave none. Used by `context.ts` to label the live
   * message when the sender has no directory profile to draw a name from. */
  readonly senderName: string | null;
  readonly chatId: Jid;
  /** `null` for an image-only message with no caption — check `image`
   * before deciding there's nothing for Anya to respond to (an early
   * `text === null` return, without checking `image` too, would silently
   * drop every uncaptioned image). */
  readonly text: string | null;
  readonly image: InboundImage | null;
  /** `null` unless this message is a real WhatsApp voice note (`ptt`) — see
   * `InboundVoiceNote`'s own doc comment. `turn.ts` transcribes this lazily,
   * the same "only after the trigger gate says so" timing `image.download()`
   * already follows, never here in the input itself. */
  readonly voiceNote: InboundVoiceNote | null;
  readonly capabilities: ReadonlySet<CapabilityKey>;
  /** Is this turn from one of `config.whatsapp.creatorJids`? Carried
   * separately from `capabilities` (which already contains every key for a
   * creator, same as the organiser DM) because holding `manage_roles` in
   * that resolved set isn't enough to actually assign a role —
   * `tools/roles/server.ts`'s `checkAuthority` independently re-derives
   * `manage_roles` and a rank from this JID's own `role_grants` rows, which
   * neither a creator nor an organiser has any of, so *both* re-derived
   * checks fail for either identity, not only the rank one. This flag is
   * what lets `turn.ts` tell `tools/roles/server.ts` to skip both of those
   * checks entirely for a creator specifically (not for the organiser DM —
   * see `config/index.ts`'s `creatorJids` doc comment for why that asymmetry
   * is deliberate). */
  readonly isCreator: boolean;
  /** `null` for a DM (the organiser DM has no group to name) or when
   * multi-group support isn't configured for this org yet — `context.ts`
   * only injects a group-context line when this is non-null. */
  readonly group: ChapterGroup | null;
  /** The vendor's own message id (`InboundMessage.id`), `null` when the
   * vendor gave none — `context.ts`'s recent-history block excludes the
   * triggering message itself by this when available (`history.ts`). */
  readonly providerMessageId: string | null;
  /** This message's own internal `messages.id` row, as returned by
   * `recordInboundMessage` — `null` when recording failed or this was a
   * redelivered duplicate (`onConflictDoNothing`). The memory ledger's
   * write path (`memory/extract.ts`) requires this as `sourceMessageId`;
   * `null` here means "nothing to extract from," not an error. */
  readonly sourceMessageId: string | null;
  /** When this message was actually sent, per the vendor — the extraction
   * write path records this as `observedAt`, distinct from whenever the
   * classifier call itself happens to run. */
  readonly sentAt: Date;
  readonly isGroup: boolean;
  /** The reply-quote accessor from the inbound message, or `null` when this
   * message is not a reply. Passed as the accessor rather than a resolved
   * value, matching `image`/`voiceNote`: a turn that never reaches prompt
   * assembly (a usage-cap block, an early return) should not pay to resolve a
   * quote nothing will read. */
  readonly repliedTo: RepliedToAccessor | null;
}

export interface AgentTurnResult {
  /** The text to send back, or null if the turn produced nothing to say
   * (e.g. every event was a tool call with no closing text — treated as a
   * real, loggable case, not an error). Never contains the raw
   * `[[sticker:mood]]` marker — `turn.ts` strips it before this is set.
   * Equal to `replySegments.join("\n\n")` whenever `replySegments` is
   * non-null — kept as its own field so anything that wants "what did she
   * say" as one string (memory extraction, tests) needs no changes. */
  readonly replyText: string | null;
  /**
   * The ordered bubbles `handle-message.ts` sends as separate WhatsApp
   * messages (`agent/bubble-marker.ts`, ADR 0013-adjacent — structural
   * splitting, same treatment as the sticker/retract markers). `null`
   * exactly when `replyText` is `null` (nothing to say at all); otherwise
   * always at least one entry. **Not** a "no marker ⟹ one segment"
   * invariant since PR #28 flipped bubble-splitting from opt-in to
   * opt-out (corrected here, code review, PR #28 — this comment
   * previously stated that stale invariant): a reply with the feature
   * disabled is always `[replyText]`, but with it enabled, a bare newline
   * alone — no `[[break]]` needed — routinely produces more than one
   * segment; the only real guarantee is "at least one entry, capped at
   * `MAX_BUBBLES_PER_TURN`." `memoryNote`/`usageNote` (the two
   * deterministic, never-model-authored appends) are attached to the
   * **last** entry only.
   */
  readonly replySegments: readonly string[] | null;
  /** A mood to send as a sticker alongside the reply, or null. Only ever a
   * name from `STICKER_MANIFEST` — `turn.ts` validates the model's marker
   * with `isStickerMood` before setting this, never passes an unvalidated
   * string through. */
  readonly sticker: StickerMood | null;
  /** True when the model ended its reply with `[[retract]]` — someone objected
   * that what she just said should not have been said here, and her previous
   * turn's messages in this chat should be unsent for everyone
   * (`agent/retract-marker.ts`). Never contains the marker itself; `turn.ts`
   * strips it before this is set. */
  readonly retract: boolean;
  readonly isError: boolean;
}
