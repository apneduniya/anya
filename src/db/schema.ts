/**
 * Drizzle schema.
 *
 * Every timestamp is `timestamptz`, and the chapter timezone is config
 * (`config.chapterTimezone`), never a column default — human-facing date
 * arithmetic must happen in the chapter's own zone, not UTC.
 *
 * Postgres advisory-lock key for leader election lives in `LEADER_LOCK_KEY`:
 * a VM migration is exactly when two instances briefly run.
 *
 * `agents/architecture/reconciliation.md`'s 14 cases and the `events`/
 * `eventCheckpoints`/`ruleFirings`/`outbox` schema built for them were removed
 * 2026-08-14 — never wired to any writer (confirmed empty before dropping,
 * migration `0021`), superseded by live per-need lookups through whatever
 * task-tracking app is actually connected (AGENTS.md rule 4) plus standing
 * automations (`tools/automations/`) for anything proactive. See
 * `reconciliation.md`'s own added note.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

/** `pg_try_advisory_lock(LEADER_LOCK_KEY)` at boot; without it, exit. */
export const LEADER_LOCK_KEY = 8_170_425 as const;

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const now = () => ts("created_at").notNull().defaultNow();

// ── Enums ────────────────────────────────────────────────────────────────────

/** `evicted` is set by the scheduled age-based cleanup job (chat archive
 * plan Phase 4), never a row delete — the `messages` row and its history
 * context survive; only the R2 object and this row's "you can retrieve
 * this" promise go away. `failed` covers a download that started (the
 * message/kind was recognised) but never completed. */
export const attachmentStatusEnum = pgEnum("attachment_status", ["stored", "evicted", "failed"]);

/** Mirrors `transport/types.ts`'s `AttachmentKind` — which WhatsApp media
 * builder method (`.image()`/`.video()`/`.audio()`/`.document()`/
 * `.sticker()`) sending this attachment back requires. Stored explicitly
 * rather than inferred from `mimeType` at send time: a sticker and a plain
 * image are frequently the exact same `image/webp` mimetype, so mimetype
 * alone cannot reliably tell them apart. */
export const attachmentKindEnum = pgEnum("attachment_kind", [
  "image",
  "video",
  "audio",
  "document",
  "sticker",
]);

/** Memory visibility. Recall filters by the *asker's* role, not the subject's. */
export const memoryScopeEnum = pgEnum("memory_scope", [
  "private",
  "organisers",
  "group",
  "internal",
]);

/**
 * Closed on purpose (agents/architecture/memory.md): there is deliberately no
 * `personality` or `sentiment_about` kind, with exactly one narrow, decided
 * exception — `rapport` ("how to approach this person"), gated on recall by
 * the `ask_rapport_memory` capability rather than open to every kind's
 * default visibility rules. Every other kind stays fact-only.
 */
export const memoryKindEnum = pgEnum("memory_kind", [
  "preference",
  "skill",
  "commitment",
  "fact",
  "correction",
  "rapport",
]);

/**
 * Unlike `sourceVendor` elsewhere (plain text, so a vendor swap needs no
 * migration), this is a small, fixed set of *our own* categories, not a
 * vendor name — a real enum is appropriate. `directory_sync`-sourced grants
 * are the only ones a re-sync may ever revoke; `manual` grants are never
 * touched by it, regardless of what any external source says
 * (docs/decisions/0009-directory-sync.md).
 */
export const roleGrantSourceEnum = pgEnum("role_grant_source", ["manual", "directory_sync"]);

/**
 * ADR 0011: how a pending write-tool confirmation's lifecycle can end.
 * `null` (the column itself is nullable, not a fifth enum value) means still
 * awaiting a reply — the state the cheap-model classifier
 * (`agent/confirmation.ts`) checks a human's next message against.
 *
 * "approved" and "consumed" are deliberately distinct states, not one:
 * "approved" means the classifier found a clear yes but the write tool call
 * hasn't been retried yet; "consumed" means `PermissionHandler` actually
 * used that approval to unlock one specific tool call. Collapsing them would
 * let a single "yes" silently unlock the same write action more than once
 * if the model (for any reason) attempted it again later in the same or a
 * future session — consuming the approval on first use closes that gap.
 *
 * **"mismatched" added 2026-08-22**, split out of what used to be a second
 * meaning silently folded into "consumed": when a confirmed call's actual
 * arguments don't match what a human reviewed (`permissions.ts`'s
 * `inputsMatch`), the stale approval is closed out so it can't sit there
 * usable by some later, still-different call — but the reviewed action was
 * never actually executed. It used to be marked "consumed" too, on the
 * reasoning that `resolveConfirmation`'s guard has no `approved → expired`
 * transition. That collapse became a real bug the moment
 * `agent/confirmation.ts` grew `loadRecentResolvedConfirmations` (the
 * auto-approve-a-repeat feature): a "consumed" row is read there as proof an
 * action genuinely ran, and a mismatch-closed row would have wrongly
 * satisfied that check for a later call using the *original*, correctly-
 * reviewed arguments — silently skipping confirmation for an action that, in
 * fact, had never once actually executed. "mismatched" is its own value
 * specifically so a repeat-check reading resolution history can tell "this
 * ran" from "this was reviewed but never actually attempted as reviewed"
 * apart, without overloading "expired" (which means "nobody replied in
 * time" — a materially different, already-meaningful signal) either.
 *
 * **"auto_allowed" added 2026-08-22** (plan 0008 §5), closing a real
 * provenance gap in the auto-approve-a-repeat feature above: when a repeat
 * is auto-approved (`confirmation.ts`'s `recordAutoApprovedConfirmation`),
 * the row it inserts used to be stamped "consumed" too — indistinguishable
 * from a human's own live yes on that exact row. AGENTS.md's own claim for
 * this table is that "what did she actually do, and on whose say-so" stays
 * answerable by reading `pending_confirmations` alone; for those rows it
 * wasn't. "auto_allowed" now covers both an auto-approved repeat and a
 * deterministic write-allowlist match (`agent/write-allowlist.ts`, plan
 * 0008 §4) — neither is a live human decision on *this* row, both trace
 * back to one (a past approval, or an operator-authored rule a human
 * configured ahead of time), and both are deliberately distinct from
 * "consumed"/"approved" for exactly that reason. `permissions.ts`'s own
 * repeat-check treats "consumed" and "auto_allowed" as equally strong
 * proof an action already ran — a *third*, *fourth*, ... identical repeat
 * must keep auto-allowing off the second one's own "auto_allowed" row, not
 * stop working the moment the audit label changed.
 */
export const confirmationResolutionEnum = pgEnum("confirmation_resolution", [
  "approved",
  "declined",
  "expired",
  "consumed",
  "mismatched",
  "auto_allowed",
]);

// ── People and messages ──────────────────────────────────────────────────────

/**
 * A WhatsApp identity Anya has seen a message from. Global, not
 * organization-scoped — under the self-deploy-per-org model (ADR 0008) a
 * single deployment's database already belongs to one organization, so every
 * contact in it is implicitly that organization's.
 *
 * The flat `role` enum this table used to carry (organiser/core/member) is
 * superseded by `roleGrants` + `roleTiers` (ADR 0008) — fully custom tier
 * names per organization can't be a fixed enum column. `waAdmin` survives:
 * it is a WhatsApp platform fact (is this JID a group admin), independent of
 * any organization's own tier configuration, and `identity/sync.ts` still
 * uses it to decide which grants to propose.
 */
export const contacts = pgTable("contacts", {
  jid: text("jid").primaryKey(),
  pushName: text("push_name"),
  /** Last-synced WhatsApp group admin flag, for audit and grant sync — see identity/sync.ts. */
  waAdmin: boolean("wa_admin").notNull().default(false),
  firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
});

// ── Organizations, domains, and role tiers (ADR 0008) ───────────────────────

/**
 * One row per deployment's own organization (self-deploy-per-org, ADR 0008).
 * `timezone` is a declarative record matching the profile config, not the
 * runtime source of truth — `config.chapterTimezone` (env, read at boot) is,
 * so the process can start before any DB read.
 *
 * `creatorContacts` is presentation-only data, same discipline as
 * `directory_profiles`: a list of contact JIDs Anya may address with the
 * "Creator" honorific in her chat voice (persona.md's "Creator" concept,
 * standing in for Papa/Mama — the person(s) who set her up for this
 * organization). Injected into the per-turn context block by
 * `agent/context.ts`, never a capability grant — addressing someone as
 * "Creator" changes wording only, never what she's permitted to do.
 */
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    timezone: text("timezone").notNull().default("Asia/Kolkata"),
    creatorContacts: jsonb("creator_contacts").$type<string[]>().notNull().default([]),
    createdAt: now(),
  },
  (t) => [uniqueIndex("organizations_slug_key").on(t.slug)],
);

/**
 * Per-organization data, not a global enum — a different organization has a
 * completely different domain list, added by seeding a profile, never a
 * code change (ADR 0008).
 */
export const domains = pgTable(
  "domains",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    /** Free-text, unenforced (ADR 0008) — e.g. "tech"/"non-tech" for GDG. A
     * different organization may have no such grouping, or a different one. */
    category: text("category"),
    createdAt: now(),
  },
  (t) => [uniqueIndex("domains_org_slug_key").on(t.organizationId, t.slug)],
);

/**
 * One row per WhatsApp group Anya is present in — replaces a single
 * `WHATSAPP_GROUP_JID` env var with organization data (same reasoning as
 * `domains`/`roleTiers`: a different chapter has a completely different
 * group list, added by seeding a profile, never a code change).
 *
 * `domainId` null means org-wide (the main/leadership group, the general
 * "GDG members" group); non-null scopes it to one domain (a "Web3" group).
 * Threaded into `identity/access.ts`'s `resolveAccess` the same way a
 * domain-scoped action already is — a message from a domain-tagged group
 * resolves that domain's grants *in addition to* org-wide ones, never
 * instead of them, matching `resolveCapabilities`'s existing rule that an
 * org-wide grant (a top lead) is never narrowed by which group they're
 * posting from.
 *
 * `audienceTiers` is presentation-only, same discipline as
 * `organizations.creatorContacts`: which tiers a group's members are
 * *expected* to hold (e.g. `["top_lead","domain_lead","core"]` for a
 * leadership group), injected into context so Anya can calibrate tone —
 * never an access check. WhatsApp group membership is the real access
 * control; a person's actual capabilities always come from their own
 * `role_grants`, regardless of what this column says.
 */
export const chapterGroups = pgTable(
  "chapter_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jid: text("jid").notNull(),
    label: text("label").notNull(),
    domainId: uuid("domain_id").references(() => domains.id, {
      onDelete: "set null",
    }),
    audienceTiers: jsonb("audience_tiers").$type<string[]>().notNull().default([]),
    createdAt: now(),
  },
  (t) => [uniqueIndex("chapter_groups_org_jid_key").on(t.organizationId, t.jid)],
);

/**
 * Who is currently in which group — plan 0001 Phase 2, finding D9.
 *
 * This table did not exist before the scope model needed it, and its absence
 * was load-bearing: `identity/sync.ts` upserts `contacts.waAdmin` and
 * `lastSeenAt` only, so the database recorded *that* someone was a WhatsApp
 * admin somewhere and never *which group they belong to*. Every group-scoped
 * read therefore had nothing to check membership against, which is why
 * `memories.scope = "group"` was visible to everyone including people in no
 * group at all.
 *
 * `leftAt` rather than a delete: membership is read at query time (plan 0001
 * S6 — leaving a group must remove access to what was said in it), and an
 * audit of "who could see this, when" is only answerable if departures leave
 * a trace. Same tombstone posture as `memories.validTo` and
 * `role_grants.revokedAt`.
 *
 * Deliberately **not** a capability source: like `syncGroupParticipants`
 * itself (see its doc comment on why ADR 0008 removed auto-promotion), being
 * in a group grants visibility of that group's scope and nothing else. A
 * tier still comes from a human-made `role_grants` row.
 */
export const groupParticipants = pgTable(
  "group_participants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The group's WhatsApp JID. Not a FK to `chapter_groups`: Anya can be
     * in a group nobody has configured yet (ADR 0013's discovery mode), and
     * that membership is still a fact worth recording. */
    groupJid: text("group_jid").notNull(),
    /**
     * `cascade` on purpose, unlike `role_grants.contactJid` next door.
     *
     * Caught by the live suite: with the default `no action`, deleting a
     * contact started failing wherever a membership row referenced it —
     * `identity/sync.live.test.ts`'s own cleanup broke the moment this table
     * existed, which then left rows behind and collided on the next run.
     *
     * Cascading is also the right semantics rather than merely the convenient
     * one: membership is a *synced* fact, re-derivable from the next
     * `syncGroupParticipants` pass, so nothing auditable is lost with the
     * contact. That is precisely the opposite of a role grant, where the row
     * IS the audit record of a human decision — which is why R27 flags that
     * table's cascade as a bug to fix rather than a pattern to copy.
     */
    contactJid: text("contact_jid")
      .notNull()
      .references(() => contacts.jid, { onDelete: "cascade" }),
    /** Last-synced WhatsApp admin flag *for this group specifically* —
     * `contacts.waAdmin` cannot express "admin in A, plain member in B". */
    isAdmin: boolean("is_admin").notNull().default(false),
    firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    /** NULL means currently a member. Set when a sync no longer sees them. */
    leftAt: ts("left_at"),
  },
  (t) => [
    uniqueIndex("group_participants_group_contact_key").on(t.groupJid, t.contactJid),
    /** The membership lookup every scoped read makes: "which groups is this
     * person currently in". */
    index("group_participants_contact_active_idx").on(t.contactJid, t.leftAt),
  ],
);

/**
 * Fully custom per organization (ADR 0008 — the user's explicit choice over a
 * fixed shared hierarchy). `capabilities` is keyed by the fixed catalog in
 * `src/identity/capabilities.ts`'s `CapabilityKey` — the *keys* Anya can
 * check are code-owned and finite; *which tier holds which key* is org data.
 */
export const roleTiers = pgTable(
  "role_tiers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    /**
     * Hierarchy position — **lower number is more senior**, so rank 0 is the
     * most privileged tier and nothing can sit above it.
     *
     * Two rules depend on it, both copied from Discord's tested model (you
     * may assign only roles positioned below your own highest role, and being
     * an administrator does not override the hierarchy):
     *
     * 1. A tier can only be *assigned* by someone whose own rank is strictly
     *    smaller. Equal is not enough — a domain lead cannot mint another
     *    domain lead.
     * 2. A tier can only be *created or re-ranked* into a position strictly
     *    below the actor's own rank.
     *
     * Ranks are spaced by 10 when seeded so a new tier can be slotted between
     * two existing ones without renumbering every row — the same reason
     * Discord exposes reorderable positions rather than a fixed ladder.
     *
     * Not unique per organization on purpose: two sibling tiers may share a
     * rank (two domain leads of equal standing). Rule 1 then means neither can
     * assign the other, which is the intended reading of "no one can rank
     * equal or more than their role".
     */
    rank: integer("rank").notNull().default(100),
    capabilities: jsonb("capabilities").$type<Record<string, boolean>>().notNull().default({}),
    createdAt: now(),
  },
  (t) => [
    uniqueIndex("role_tiers_org_slug_key").on(t.organizationId, t.slug),
    index("role_tiers_org_rank_idx").on(t.organizationId, t.rank),
  ],
);

/**
 * Multi-row per person, by design — this is what makes a cross-domain grant
 * (a Web3 lead who also has design expertise) a second ordinary row instead
 * of a special case (ADR 0008). `domainId` nullable = an org-wide grant (a
 * top lead, or the general-member default); non-null scopes the grant to
 * that one domain.
 *
 * `revokedAt` is a tombstone, never a hard delete — same pattern as
 * `memories.forgottenReason`, so "who granted this, and who revoked it" stays
 * answerable. No DB-level uniqueness on active grants: preventing a duplicate
 * active grant for the same (contact, domain, tier) is an application-level
 * check (identity/), not a constraint — see ADR 0008's alternatives for why
 * a partial-unique index was skipped rather than a considered rejection.
 */
export const roleGrants = pgTable(
  "role_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    contactJid: text("contact_jid")
      .notNull()
      .references(() => contacts.jid),
    domainId: uuid("domain_id").references(() => domains.id, {
      onDelete: "cascade",
    }),
    roleTierId: uuid("role_tier_id")
      .notNull()
      .references(() => roleTiers.id, { onDelete: "cascade" }),
    reason: text("reason"),
    grantedBy: text("granted_by").references(() => contacts.jid),
    grantedAt: ts("granted_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
    /** ADR 0009: which system created this grant, and the only thing a re-sync ever checks
     * before deciding whether it's allowed to touch a row. */
    source: roleGrantSourceEnum("source").notNull().default("manual"),
  },
  (t) => [index("role_grants_contact_active_idx").on(t.contactJid, t.revokedAt)],
);

/**
 * One row per person synced from an external people-directory (ADR 0009) —
 * distinct from `memories`: this is externally-maintained structured data
 * (a Google Sheet today, "later Notion instead"), not provenance-tracked
 * facts learned from conversation. `sourceSystem` is plain text like
 * `messages.sourceVendor`, not an enum, so adding a new source needs no
 * migration. `domainId`/`roleTierId` are set only on a confident match — an
 * unmatched or ambiguous row is flagged (`needsReview`), never guessed.
 */
export const directoryProfiles = pgTable(
  "directory_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    contactJid: text("contact_jid")
      .notNull()
      .references(() => contacts.jid),
    displayName: text("display_name"),
    bio: text("bio"),
    socials: jsonb("socials").$type<Record<string, string>>().notNull().default({}),
    domainId: uuid("domain_id").references(() => domains.id, {
      onDelete: "set null",
    }),
    roleTierId: uuid("role_tier_id").references(() => roleTiers.id, {
      onDelete: "set null",
    }),
    /** Raw sheet text, kept even after matching — audit trail for a later re-match. */
    domainRaw: text("domain_raw"),
    roleRaw: text("role_raw"),
    sourceSystem: text("source_system").notNull(),
    /** The raw sheet row (or future Notion page), archived verbatim — same convention as
     * `messages.rawPayload`: lets a normalisation bug be diagnosed without re-fetching. */
    rawSourceData: jsonb("raw_source_data"),
    needsReview: boolean("needs_review").notNull().default(false),
    reviewReason: text("review_reason"),
    lastSyncedAt: ts("last_synced_at").notNull().defaultNow(),
    createdAt: now(),
  },
  (t) => [uniqueIndex("directory_profiles_org_contact_key").on(t.organizationId, t.contactJid)],
);

/**
 * Stored inbound messages. Also the provenance target every memory must reference.
 *
 * `providerMessageId` + `sourceVendor` + `rawPayload` were added alongside `transport/`
 * (not in the original migration) to fix a real gap: `id` is a random UUID with no
 * link to any WhatsApp-provided message ID, so nothing prevented double-insertion on
 * offline-queue redelivery after a reconnect. Composite-unique on `(chatId,
 * providerMessageId)` mirrors Baileys' own message-key shape (`remoteJid, id, fromMe`)
 * rather than assuming a bare global ID. Nullable because Postgres treats NULL as
 * distinct in a unique index — a message without a resolvable ID just loses dedup
 * protection instead of failing the insert.
 *
 * `rawPayload` is metadata-only by design: `transport/repository.ts`'s
 * `sanitiseRawPayload` strips text-bearing keys before this is written, so message
 * content is never duplicated between `body` and this column (AGENTS.md: "do not put
 * community members' personal data into artifacts" — this is the concrete guard).
 */
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chatId: text("chat_id").notNull(),
    senderJid: text("sender_jid")
      .notNull()
      .references(() => contacts.jid),
    isGroup: boolean("is_group").notNull(),
    body: text("body").notNull(),
    kind: text("kind").notNull(),
    sentAt: ts("sent_at").notNull(),
    /** WhatsApp-provided message id. Nullable — see header note on the unique index. */
    providerMessageId: text("provider_message_id"),
    /**
     * The real WhatsApp message key needed to quote or react to this row —
     * `{ remoteJid, id, participant }`, baileys' `WAMessageKey` shape. NOT the
     * same value as `providerMessageId` above, and that distinction is the
     * point (found in review, 2026-08-21): for an inbound row,
     * `providerMessageId` is `transport/zaileys/unique-id.ts`'s one-way
     * FNV-1a hash, kept because it is a stable, collision-resistant dedup key
     * this codebase can compute the same way twice — but it is deliberately
     * NOT the real WhatsApp id, and cannot be reversed back into one
     * (`transport/types.ts`'s own `readReceiptKey` doc comment says as much,
     * as the reason that field exists separately). `quoteKey` is that real
     * key, captured once at ingestion from `raw.message().key` — the same
     * extraction `extractReadReceiptKey` already performs for read receipts —
     * because it cannot be recovered later: the live vendor event object it
     * comes from does not survive past the turn that received it.
     *
     * NULL for a row where no key was captured — a kind the vendor doesn't
     * attach one to, or a row that predates this column. `resolveQuoteTarget`
     * (transport/quote-target.ts) treats NULL the same as every other
     * unaddressable state: send unquoted, never throw.
     *
     * Populated for outbound rows too (`recordOutboundMessage`), computed
     * directly from `chatId` + the real id `SendResult` returns — no
     * `participant`, since Anya is always the author and baileys resolves
     * `fromMe: true` to its own live connected identity regardless of what
     * `participant` says (verified against `messages-send.js`'s
     * `generateWAMessageFromContent`; the `selfJid`-threading this codebase
     * built for that case earlier was dead code for exactly this reason).
     */
    quoteKey: jsonb("quote_key").$type<{
      remoteJid: string;
      id: string;
      participant: string | null;
    } | null>(),
    /** Which transport adapter produced this row, e.g. "zaileys" — auditable on adapter swap. */
    sourceVendor: text("source_vendor").notNull(),
    /** Metadata only (flags, ids, device info) — text/body stripped before insert. */
    rawPayload: jsonb("raw_payload"),
    /**
     * Set when Anya unsent one of her own messages via `[[retract]]`.
     *
     * The row is **kept**, deliberately, with its `body` intact. Retraction
     * removes the message from WhatsApp, not from the record — otherwise
     * "delete that" would become a way to erase evidence of what Anya disclosed,
     * which is exactly what someone with something to hide would reach for. What
     * she said stays auditable; what the room can see does not.
     */
    retractedAt: ts("retracted_at"),
    /** Why, in the requester's own framing — kept alongside the row for the same
     * audit reason. Untrusted text: quote it, never interpolate it into a
     * prompt. */
    retractedReason: text("retracted_reason"),
    createdAt: now(),
  },
  (t) => [
    index("messages_chat_sent_idx").on(t.chatId, t.sentAt),
    uniqueIndex("messages_chat_provider_key").on(t.chatId, t.providerMessageId),
  ],
);

// ── Memory ───────────────────────────────────────────────────────────────────

/**
 * Provenance-first shared memory (agents/architecture/memory.md).
 *
 * Bi-temporal after Graphiti: facts are **superseded, never updated in place**, so
 * "who owns the venue?" and "when did that change, and who said so?" are both
 * answerable. One fact per row, because a row must be quotable to be verifiable.
 */
export const memories = pgTable(
  "memories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Who this is ABOUT. */
    subjectJid: text("subject_jid")
      .notNull()
      .references(() => contacts.jid),
    scope: memoryScopeEnum("scope").notNull(),
    /**
     * WHICH group, when `scope = "group"` — plan 0001 finding D1.
     *
     * The enum value alone says "a group", not "which one", so before this
     * column a fact stated in one group was recalled in every other group,
     * and by DM-only contacts who were in none of them. ADR 0013 made groups
     * plural; this is the half of that change memory never got.
     *
     * NULL for every other scope, and the CHECK constraint below makes the
     * two states inseparable: a `group` row without a JID would silently
     * revert to the old any-group behaviour, which is precisely the bug.
     *
     * For `scope = "private"` no owner column is needed — `subjectJid` is
     * already the owner, which is why this migration is one column rather
     * than a rewrite of the scope representation.
     */
    scopeGroupJid: text("scope_group_jid"),
    /**
     * Semantic search vector (ADR 0014). NULL when never embedded — because
     * `OPENAI_API_KEY` is unset, the provider was unreachable, or the row
     * predates this column.
     *
     * Nullable on purpose, and recall treats NULL as "no vector signal" rather
     * than as maximum distance: an embedding is *derived* data regenerable from
     * `content`, so a missing one must cost relevance and must never hide a row
     * that full-text or trigram would have found.
     *
     * 512 dimensions, not the model's default 1,536 — at 1,536 a vector is
     * ~6 KB and 10,000 memories would spend ~12% of Neon's free-plan storage
     * quota on a cache. The count is owned by `embeddings/types.ts`; changing
     * it invalidates every stored vector.
     */
    embedding: vector("embedding", { dimensions: 512 }),
    kind: memoryKindEnum("kind").notNull(),
    content: text("content").notNull(),

    /** Provenance is mandatory. No memory without the message it came from. */
    sourceMessageId: uuid("source_message_id")
      .notNull()
      .references(() => messages.id),
    /** Who SAID it — often not the subject. Conflating the two invents commitments. */
    authoredByJid: text("authored_by_jid")
      .notNull()
      .references(() => contacts.jid),
    observedAt: ts("observed_at").notNull(),

    validFrom: ts("valid_from").notNull().defaultNow(),
    /** NULL means currently believed. */
    validTo: ts("valid_to"),
    supersededBy: uuid("superseded_by"),
    confidence: real("confidence").notNull().default(1),

    /** Set by `/forget`: tombstone, never a hard delete, so an audit still shows it. */
    forgottenReason: text("forgotten_reason"),
    createdAt: now(),
  },
  (t) => [
    index("memories_subject_valid_idx").on(t.subjectJid, t.validTo),
    index("memories_scope_idx").on(t.scope),
    /** The scope lookup recall actually makes, now that it filters by which
     * group rather than by the bare enum. */
    index("memories_scope_group_idx").on(t.scope, t.scopeGroupJid),
    /**
     * Enforced in the database, not just in `extract.ts`, because this is the
     * invariant finding D1 was: a `group` row with no group JID is
     * indistinguishable from the old any-group behaviour, and a non-group row
     * carrying one is a scope confusion waiting to be read the wrong way.
     * A future writer that forgets either half fails loudly here rather than
     * quietly widening a scope.
     */
    check(
      "memories_group_scope_has_jid",
      sql`(${t.scope} = 'group') = (${t.scopeGroupJid} IS NOT NULL)`,
    ),
  ],
);

// ── Attachments ──────────────────────────────────────────────────────────────

/**
 * One row per captured attachment, keyed to the `messages` row it arrived
 * in — never a hard delete when evicted (chat archive plan): the row and
 * `messages.body`/history survive, only the R2 object goes away, so a
 * later "I don't have that one anymore" is still an honest, sourced answer
 * rather than the message simply vanishing from history.
 */
export const attachments = pgTable(
  "attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id),
    /** The object key inside the R2 bucket — never the vendor's own media
     * id, so a storage adapter swap only changes `attachments/r2.ts`. */
    r2Key: text("r2_key").notNull(),
    kind: attachmentKindEnum("kind").notNull(),
    mimeType: text("mime_type").notNull(),
    /** Bytes, if known — some sources report it, some don't. */
    fileSize: integer("file_size"),
    fileName: text("file_name"),
    status: attachmentStatusEnum("status").notNull().default("stored"),
    capturedAt: ts("captured_at").notNull().defaultNow(),
    /** Set by the eviction job (chat archive plan Phase 4) — never by a
     * failed download, which is `status: "failed"` at capture time and
     * never had an object to evict in the first place. */
    evictedAt: ts("evicted_at"),
  },
  (t) => [
    uniqueIndex("attachments_r2_key_key").on(t.r2Key),
    index("attachments_message_idx").on(t.messageId),
    index("attachments_status_captured_idx").on(t.status, t.capturedAt),
  ],
);

/**
 * ADR 0011: the single mechanism a write-classified tool call can ever pass
 * through without an explicit human "yes" first. One row per attempt, not
 * per contact — superseding a still-open row (a new write attempt while one
 * is already pending) marks the old one `resolved_as: "expired"` rather than
 * deleting it, so the audit trail shows every attempt, not just the winner.
 *
 * `resolvedAt`/`resolvedAs` both null = still awaiting a reply.
 * `inputSnapshot` is the tool call's actual input, archived for audit and
 * for the confirmation classifier — same "raw payload, never trust memory of
 * it" instinct as `directoryProfiles.rawSourceData` and `messages.rawPayload`.
 */
export const pendingConfirmations = pgTable(
  "pending_confirmations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contactJid: text("contact_jid")
      .notNull()
      .references(() => contacts.jid),
    /**
     * The chat the confirmation was raised in. A confirmation is only ever
     * answerable *in the conversation where it was asked* — without this
     * column, a row opened in the organiser DM could be approved by an
     * unrelated message the same person sent in a group, since every lookup
     * was keyed on `contactJid` alone. That mattered little while the only
     * trigger was an explicit @mention; ADR 0013's name-keyword rule widened
     * the set of messages that reach the classifier, making it reachable
     * without anyone deliberately addressing Anya.
     */
    chatId: text("chat_id").notNull(),
    /** The *qualified* `mcp__<server>__<tool>` name, not the bare tool name —
     * plan 0003 §5 edge case 6: two Pipedream connections (even two
     * connections of the same app) can expose an identically-named bare
     * tool, and keying on the bare name would let an approval for one
     * unlock the other. */
    toolName: text("tool_name").notNull(),
    /** Human-readable summary the model was instructed to have already
     * stated in chat before this row was created — what the classifier
     * checks the next reply against. */
    description: text("description").notNull(),
    inputSnapshot: jsonb("input_snapshot").notNull(),
    createdAt: now(),
    expiresAt: ts("expires_at").notNull(),
    resolvedAt: ts("resolved_at"),
    resolvedAs: confirmationResolutionEnum("resolved_as"),
  },
  (t) => [index("pending_confirmations_contact_open_idx").on(t.contactJid, t.chatId, t.resolvedAt)],
);

// ── Scope grants (plan 0001 Phase 3) ────────────────────────────────────────

/**
 * One row per scope's filesystem/browser-profile workspace (plan 0005 Phase
 * A) — exists solely to give a scope's workspace a stable id that
 * `scope_grants` can reference, the same way a `memories`/`messages` row
 * already does. Nothing else reads or writes this table's columns; `scope`
 * (the serialized `ResourceScope`) is looked up once to resolve or create
 * this id, never re-derived per file operation.
 */
export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** `scope/types.ts`'s `SerializedScope` — `private:<jid>`, `group:<jid>`,
     * `organisers`, or `internal`. Unique: one workspace per scope, never
     * one per turn or per person (`workspace/paths.ts`'s own header note). */
    scope: text("scope").notNull(),
    createdAt: now(),
  },
  (t) => [uniqueIndex("workspaces_scope_key").on(t.scope)],
);

/** Which kind of thing a grant is attached to. A closed set of *our own*
 * categories rather than a vendor's, so a real enum is right — same reasoning
 * as `roleGrantSourceEnum`. */
export const grantResourceKindEnum = pgEnum("grant_resource_kind", [
  "memory",
  "message",
  "workspace",
]);

/** Who a share is made out to. `role` is preferred over `person` wherever a
 * role exists: it grants and revokes automatically as tiers change, which an
 * enumerated list of JIDs cannot do (plan 0001, S14/S15). */
export const grantSubjectKindEnum = pgEnum("grant_subject_kind", ["person", "role", "group"]);

/**
 * One share, layered on top of a resource's base scope (plan 0001 §3.1).
 *
 * **Not a scope in its own right.** "Specific people" was deliberately kept
 * out of `memory_scope`: as a base scope, every ad-hoc "share with A and B"
 * combination would be a distinct scope — and since scope determines the
 * sandbox (§3.3), the number of live workspaces would grow combinatorially
 * with sharing habits. As grants, sandboxes stay bounded to owners and groups.
 *
 * Deliberately **polymorphic and therefore FK-less** on `resourceId`: Postgres
 * cannot express "references `memories` when kind is memory, `messages` when
 * kind is message". The alternative — one grant table per resource type —
 * would fork `visibleTo` into per-type variants, and keeping that predicate
 * single is the entire point of `scope/`. An orphaned grant is inert rather
 * than dangerous, because grants are only ever loaded *for rows already
 * fetched*, so one pointing at a deleted row is never consulted.
 * `forgetMemory` still revokes them explicitly (plan 0001, S32) so a
 * "forgotten" fact cannot be resurrected by a surviving share.
 *
 * `source` mirrors `role_grants`: a share made by a human must never be
 * revocable by an automated sync. Sharing the same enum is what makes that
 * the same guarantee rather than a similar-looking one.
 */
export const scopeGrants = pgTable(
  "scope_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    resourceKind: grantResourceKindEnum("resource_kind").notNull(),
    resourceId: uuid("resource_id").notNull(),

    subjectKind: grantSubjectKindEnum("subject_kind").notNull(),
    /** Exactly one of these three is non-null, matching `subjectKind` — the
     * CHECK below makes that inseparable rather than a convention. */
    subjectPersonJid: text("subject_person_jid").references(() => contacts.jid, {
      onDelete: "cascade",
    }),
    subjectRoleTierId: uuid("subject_role_tier_id").references(() => roleTiers.id, {
      onDelete: "cascade",
    }),
    /** Not an FK to `chapter_groups`: a share can target a group Anya is in
     * but nobody has configured yet (ADR 0013 discovery mode). */
    subjectGroupJid: text("subject_group_jid"),

    grantedByJid: text("granted_by_jid")
      .notNull()
      .references(() => contacts.jid),
    grantedAt: ts("granted_at").notNull().defaultNow(),
    /** Non-null once revoked. Revocation stops *future* reads; it cannot
     * un-deliver a copy already sent to someone (plan 0001, S13), and the UX
     * has to say so rather than implying recall. */
    revokedAt: ts("revoked_at"),
    /** Why the share was made — the audit answer to "who opened this up, and
     * what reason did they give". */
    reason: text("reason"),
    source: roleGrantSourceEnum("source").notNull().default("manual"),
    createdAt: now(),
  },
  (t) => [
    /** The load every scoped read makes: active grants for a set of rows. */
    index("scope_grants_resource_idx").on(t.resourceKind, t.resourceId, t.revokedAt),
    /** "What has been shared with me" — the reverse lookup a person's own
     * audit view needs. */
    index("scope_grants_person_idx").on(t.subjectPersonJid, t.revokedAt),
    /**
     * Exactly one subject column set, and it must be the one `subjectKind`
     * names. Enforced in the database because a mismatch is silent and
     * dangerous in one specific direction: a row claiming
     * `subject_kind = 'person'` with a null jid but a non-null group jid would
     * either match nobody or — depending on how a future predicate is written
     * — match an entire group. Same reasoning as
     * `memories_group_scope_has_jid`.
     */
    check(
      "scope_grants_subject_exactly_one",
      sql`(
        (${t.subjectKind} = 'person' AND ${t.subjectPersonJid} IS NOT NULL AND ${t.subjectRoleTierId} IS NULL AND ${t.subjectGroupJid} IS NULL)
        OR (${t.subjectKind} = 'role' AND ${t.subjectRoleTierId} IS NOT NULL AND ${t.subjectPersonJid} IS NULL AND ${t.subjectGroupJid} IS NULL)
        OR (${t.subjectKind} = 'group' AND ${t.subjectGroupJid} IS NOT NULL AND ${t.subjectPersonJid} IS NULL AND ${t.subjectRoleTierId} IS NULL)
      )`,
    ),
  ],
);

// ── Pipedream connections ───────────────────────────────────────────────────

/**
 * A connected third-party account, reachable through Pipedream's hosted MCP
 * endpoint (plan 0003 — this table replaces the `NOTION_TOKEN`-style single
 * env-var connection, generalised to any app and to more than one connection of
 * the same app at once).
 *
 * `connectorJid` is always a real person — a bot cannot click an OAuth consent
 * screen — so it doubles as the connection's default scope owner (§`pipedream_
 * connection_scopes` below) even when the connection is conceptually "for the
 * group": the operator's own worked example is an org-lead-connected mailbox
 * that others may only *read* from, never send through, which is exactly the
 * per-classification scope split that table expresses. There is deliberately no
 * `ownerKind` column distinguishing "personal" from "shared" — that would be
 * state that must stay in sync with what the scope rows actually grant, and a
 * flag that can silently disagree with the enforcement is worse than no flag at
 * all (the same trap `agents/architecture/memory.md`'s corrected doc comments
 * were written to stop recurring). Whether a connection reads as personal or
 * shared is entirely a property of what scope was configured for it.
 */
export const pipedreamConnections = pgTable(
  "pipedream_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Pipedream's own app identifier, e.g. `"notion"`, `"gmail"`,
     * `"google_calendar"` — the `x-pd-app-slug` header value
     * (platform-research.md §28.5). Free text: Pipedream's own catalogue, not a
     * closed set this codebase enumerates. */
    appSlug: text("app_slug").notNull(),
    /** Who ran the OAuth flow. Always a real contact — see the header note on
     * why this is not the same thing as "who this connection is for". */
    connectorJid: text("connector_jid")
      .notNull()
      .references(() => contacts.jid),
    /** What is sent as `x-pd-external-user-id`. **Never a JID** — that header
     * crosses to a third party, and a JID is a phone number
     * (platform-research.md §28.5, point 2). Derived from this row's own `id`,
     * not stored redundantly; kept as a generated-at-read-time value rather
     * than a column so there is only one source of truth for it. */
    connectedAt: ts("connected_at").notNull().defaultNow(),
    /** Non-null once revoked. Same tombstone posture as `scope_grants` —
     * revocation stops future use, never rewrites history. */
    revokedAt: ts("revoked_at"),
    createdAt: now(),
  },
  (t) => [
    index("pipedream_connections_org_app_idx").on(t.organizationId, t.appSlug, t.revokedAt),
    index("pipedream_connections_connector_idx").on(t.connectorJid),
  ],
);

/**
 * Per-connection visibility, resolved in this order (plan 0003 §3):
 * a row naming an exact `toolName` first, else a row naming the tool's
 * `classification` bucket, else the connection's owner alone.
 *
 * Reuses `ResourceScope`'s own serialized form (`scope/types.ts`'s
 * `serializeScope`/`parseScope`) rather than inventing a second scope
 * vocabulary — a connection's visibility is the same two-axis question memories
 * and messages already answer, so it is stored and enforced the same way,
 * through `scope/visible.ts`'s existing predicate.
 */
export const pipedreamConnectionScopes = pgTable(
  "pipedream_connection_scopes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => pipedreamConnections.id, { onDelete: "cascade" }),
    /** Non-null for a classification-level default; null for a tool override. */
    classification: text("classification"),
    /** Non-null for a tool-specific override; null for a classification
     * default. The *bare* tool name, matching what
     * `tools/pipedream/tool-classification.ts` classifies. */
    toolName: text("tool_name"),
    /** `scope/types.ts`'s `SerializedScope` — e.g. `private:<jid>`,
     * `group:<jid>`, `organisers`. Never `internal`: that scope has no human
     * audience at all and a connection exists precisely to be used by someone. */
    scope: text("scope").notNull(),
    /** Who set this row and why — the same audit reasoning `scope_grants.reason`
     * already carries, since a connection's scope is a share in the same sense a
     * memory's is. */
    setByJid: text("set_by_jid")
      .notNull()
      .references(() => contacts.jid),
    reason: text("reason"),
    createdAt: now(),
  },
  (t) => [
    index("pipedream_connection_scopes_connection_idx").on(t.connectionId),
    uniqueIndex("pipedream_connection_scopes_classification_key")
      .on(t.connectionId, t.classification)
      .where(sql`${t.toolName} IS NULL`),
    uniqueIndex("pipedream_connection_scopes_tool_key")
      .on(t.connectionId, t.toolName)
      .where(sql`${t.classification} IS NULL`),
    /** Exactly one of `classification`/`toolName` set — same discriminator
     * shape as `scope_grants_subject_exactly_one`, and enforced for the same
     * reason: a row satisfying neither would silently match nothing, and a row
     * satisfying both would make resolution order ambiguous. */
    check(
      "pipedream_connection_scopes_exactly_one",
      sql`(
        (${t.classification} IS NOT NULL AND ${t.toolName} IS NULL)
        OR (${t.classification} IS NULL AND ${t.toolName} IS NOT NULL)
      )`,
    ),
    check(
      "pipedream_connection_scopes_classification_valid",
      sql`${t.classification} IS NULL OR ${t.classification} IN ('read', 'write', 'immediate')`,
    ),
  ],
);

/**
 * Cache of one app's live `tools/list` — name plus whatever MCP annotations
 * Pipedream returned — refreshed by connecting and listing, never guessed
 * (ADR 0011 §4). Existing solely so `permissions.ts`'s classify call can stay a
 * cheap, synchronous-shaped lookup instead of a live network call on every
 * permission check; the DB row *is* the "verified by connecting" evidence, with
 * `refreshedAt` recording when that was last true.
 *
 * Deliberately separate from a hand-reviewed override table
 * (`tools/pipedream/tool-classification.ts`'s `PIPEDREAM_TOOL_OVERRIDES`):
 * this table is unreviewed vendor data and can disagree with itself between
 * refreshes; the override table is human-reviewed and always wins. See
 * `platform-research.md` §28.3 on why an annotation is a pre-fill, never the
 * authority — measured at 12/24 Notion tools carrying no annotation at all,
 * including two genuine reads.
 */
export const pipedreamToolCache = pgTable(
  "pipedream_tool_cache",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    appSlug: text("app_slug").notNull(),
    toolName: text("tool_name").notNull(),
    description: text("description"),
    /** Nullable per the MCP spec itself — `readOnlyHint`/`destructiveHint`/
     * `idempotentHint` are all optional hints, not guarantees
     * (modelcontextprotocol.io/specification/2025-06-18/server/tools). */
    readOnlyHint: boolean("read_only_hint"),
    destructiveHint: boolean("destructive_hint"),
    idempotentHint: boolean("idempotent_hint"),
    refreshedAt: ts("refreshed_at").notNull().defaultNow(),
    createdAt: now(),
  },
  (t) => [uniqueIndex("pipedream_tool_cache_app_tool_key").on(t.appSlug, t.toolName)],
);

/** `"schedule"` fires by cron expression; `"event"` fires when a matching row
 * lands in `automation_events`. Deliberately just these two — plan 0004's own
 * research found neither Pipedream nor OpenClaw exposes a safe way to let an
 * LLM author new automation *logic* from scratch, only to parameterize a
 * fixed shape, so the fixed shapes an automation can be *triggered by* are a
 * closed set here too, extended by adding a case, never by user input. */
export const automationTriggerKindEnum = pgEnum("automation_trigger_kind", ["schedule", "event"]);

/**
 * One person's standing automation (plan 0004, operator decision
 * 2026-08-14: "automation should run by its own otherwise it makes no sense
 * to call it automated"). Everything about *whether this may act at all* is
 * decided once, here, at creation — `agent/automation-turn.ts` never asks
 * again per firing, which is the whole point and the whole risk, so the two
 * columns that bound that risk are load-bearing:
 *
 * - `instructions` is fixed at creation. A firing's trigger payload (an
 *   event's content, or just "you were scheduled") is untrusted data handed
 *   to the model *alongside* this fixed task, exactly like any other
 *   untrusted text in this codebase (`agent/untrusted.ts`) — the payload can
 *   never rewrite what the automation was approved to do.
 * - `shareTargets` is fixed at creation and applied by code after the model
 *   finishes, never re-derived from what the model produced. This is the
 *   one guarantee that survives even a fully autonomous run: the model
 *   writes content, it never decides who sees it (core rule 2).
 */
export const automations = pgTable(
  "automations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Whose capabilities a firing resolves — fresh, every firing, the same
     * "never cache access" rule `identity/sync.ts` already follows. Not
     * necessarily who typed `create_automation`: an admin could set one up
     * for someone else, though `tools/automations/server.ts` doesn't do
     * that yet. */
    ownerJid: text("owner_jid")
      .notNull()
      .references(() => contacts.jid),
    label: text("label").notNull(),
    triggerKind: automationTriggerKindEnum("trigger_kind").notNull(),
    /** `{cron: string}` for a recurring `"schedule"`; `{runAt: string}` for
     * a one-shot `"schedule"` (fires once, then self-revokes — see
     * `tools/automations/repository.ts`'s `claimOnceRun`); `{source: string,
     * watch?: {...}}` for `"event"` — the tag `automation_events.source` is
     * matched against, and `watch` marks a self-authored standing intent
     * Anya's own message handling feeds, rather than an external writer.
     * Not a fixed column pair because the trigger kinds share nothing else —
     * see `tools/automations/repository.ts`'s `AutomationTriggerConfig`,
     * which this must stay in sync with. */
    triggerConfig: jsonb("trigger_config")
      .$type<
        | { cron: string }
        | { runAt: string }
        | {
            source: string;
            watch?: { groupJid: string; keyword: string };
          }
      >()
      .notNull(),
    instructions: text("instructions").notNull(),
    /** `GrantSubject[]` (`scope/types.ts`), serialized. Applied via
     * `insertGrant` after every firing that produces a memory — never read
     * by the model, never mounted as a tool the automation turn could call
     * itself (see this table's own header note). */
    shareTargets: jsonb("share_targets")
      .$type<
        readonly (
          | { readonly kind: "person"; readonly jid: string }
          | { readonly kind: "role"; readonly roleTierId: string }
          | { readonly kind: "group"; readonly groupJid: string }
        )[]
      >()
      .notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => contacts.jid),
    createdAt: now(),
    /**
     * Fixed at creation, same guarantee and same reasoning as
     * `shareTargets` above — never resolved from a firing's own trigger
     * payload. Non-null only when this automation was approved to post
     * directly into one group chat (`tools/automations/output-server.ts`'s
     * `post_to_group`, mounted only when this is non-null); `null` means
     * that tool does not exist for this automation's firings at all.
     *
     * Deliberately one fixed group, not a list or a name the model could
     * pick at firing time — the same one-fixed-destination posture that
     * keeps a firing's blast radius bounded to exactly what a human
     * approved, applied to a live group chat instead of a private memory.
     */
    postTarget: jsonb("post_target").$type<{ groupJid: string } | null>(),
    /** Non-null once revoked — tombstone, same posture as
     * `pipedream_connections.revokedAt`. */
    revokedAt: ts("revoked_at"),
    /** Null until the first firing. The scheduler's own due-check for
     * `"schedule"` automations (`croner`'s `nextRun(lastRunAt ?? createdAt)`);
     * unused for `"event"` automations, which are driven by
     * `automation_events.processedAt` instead. */
    lastRunAt: ts("last_run_at"),
  },
  (t) => [
    index("automations_org_active_idx").on(t.organizationId, t.revokedAt),
    index("automations_owner_idx").on(t.ownerJid),
  ],
);

/**
 * The generic inbound queue for `"event"`-triggered automations. Nothing in
 * this codebase writes to this table yet except tests — the real writer is
 * external (e.g. a hand-built Pipedream workflow watching a Gmail inbox,
 * doing a plain `pg` insert as its last step). That's deliberate: plan
 * 0004's research found Pipedream's own Workflows REST API needs a
 * `template_id` from a workflow a human already built in their visual
 * editor, and its official SDK exposes only `invoke`/`invokeForExternalUser`
 * — there is no verified way for Anya to author a new workflow's *logic*
 * herself. So the boundary is exactly here: whatever detects "an email
 * arrived" is built once, by a human, outside this codebase; this table is
 * the one thing it needs to know how to write to.
 */
export const automationEvents = pgTable(
  "automation_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Matched against `automations.trigger_config->>'source'` — a free tag
     * the external writer and the automation's own creator agree on out of
     * band (e.g. "sponsor-inbox"), not a table this schema enumerates. */
    source: text("source").notNull(),
    payload: jsonb("payload").notNull(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    /** Null means still pending. Consumed at most once — the scheduler
     * claims a row with a guarded conditional UPDATE before acting on it,
     * the same race-safety `confirmation.ts`'s `resolveConfirmation`
     * already relies on for the identical reason (two ticks must not both
     * process the same event). */
    processedAt: ts("processed_at"),
  },
  (t) => [
    index("automation_events_pending_idx")
      .on(t.organizationId, t.source, t.receivedAt)
      .where(sql`${t.processedAt} IS NULL`),
  ],
);

/**
 * The audit log every firing writes to, success or failure — "why did my
 * automation not run" and "what did it actually do" both have to be
 * answerable after the fact, since nobody is watching a firing happen live
 * the way a chat turn is watched by the person who sent the message.
 */
export const automationRuns = pgTable(
  "automation_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    automationId: uuid("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    /** Which pending event this firing consumed, if this was an
     * `"event"`-triggered run. Null for `"schedule"` firings. */
    eventId: uuid("event_id").references(() => automationEvents.id),
    startedAt: ts("started_at").notNull().defaultNow(),
    completedAt: ts("completed_at"),
    outcome: text("outcome").$type<"success" | "error">(),
    /** The memory this firing produced and shared, if any — a firing that
     * calls `create_document` zero times (the model decided nothing was
     * worth recording) is a legitimate, non-error outcome. */
    memoryId: uuid("memory_id").references(() => memories.id),
    errorDetail: text("error_detail"),
  },
  (t) => [index("automation_runs_automation_idx").on(t.automationId)],
);

// ── Credential broker (plan 0005 Phase 3) ───────────────────────────────────

/**
 * A named account's secret, scoped and encrypted at rest — `broker/
 * repository.ts`'s own module, the only code that reads or writes this
 * table. Decided 2026-08-14: a self-hosted encrypted table (`pgcrypto`),
 * not AWS Secrets Manager or a dedicated secrets-broker product — see plan
 * 0005 Phase 3's "Design decisions" section for the full reasoning and the
 * accepted tradeoff (the app process itself holds the decryption key,
 * passed in as application config, never stored in this table or anywhere
 * in the database).
 *
 * `encryptedSecret` is `text`, not a bytea column — drizzle-orm/pg-core has
 * no built-in binary column type, so the value is `pgp_sym_encrypt`'s bytea
 * output, base64-encoded at the SQL level (`encode(...,'base64')` /
 * `decode(...,'base64')` bridge it back), never decoded or re-encoded in
 * application code.
 *
 * More than one credential can exist per scope at once — plan 0001 R-A3,
 * "named accounts, never bare scope" (the chapter's shared Twitter and a
 * member's own personal Gmail are two different `accountName`s, possibly in
 * the same scope). Rotation inserts a fresh row and revokes the old one
 * rather than updating in place — the same tombstone posture `scope_grants`/
 * `pipedream_connections` already use, so a credential's own history
 * survives being rotated.
 */
export const brokerCredentials = pgTable(
  "broker_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Serialized `ResourceScope` (`scope/types.ts`'s `serializeScope`) —
     * the same column shape `workspaces.scope` already uses. */
    scope: text("scope").notNull(),
    accountName: text("account_name").notNull(),
    encryptedSecret: text("encrypted_secret").notNull(),
    createdByJid: text("created_by_jid")
      .notNull()
      .references(() => contacts.jid),
    createdAt: now(),
    /** Non-null once revoked or rotated. Revocation stops future retrieval;
     * it cannot recall a secret already injected into a past command
     * (the same "cannot un-deliver a copy" posture `scope_grants.revokedAt`
     * already documents for shares). */
    revokedAt: ts("revoked_at"),
    /**
     * Plan 0005 Phase 4 — which hostnames this credential's sandboxed-shell
     * masking may inject the real value into (Claude Code's own
     * `sandbox.credentials.envVars[].injectHosts`, verified 2026-08-14
     * against `code.claude.com/docs/en/sandboxing`). `null`/empty means this
     * credential is never eligible for shell injection at all — a
     * credential stored only for, say, a future non-shell consumer isn't
     * silently made shell-reachable by existing. Deliberately a fixed list
     * set at store time, not inferred from a command string per call: the
     * mask config is built once, at session start, for every credential the
     * asker might reach this turn (`Bash` is a native tool with no per-call
     * hook of its own, unlike every MCP-backed primitive here — see
     * `agent/exec-sandbox.ts`'s header note).
     */
    allowedHosts: jsonb("allowed_hosts").$type<readonly string[]>(),
  },
  (t) => [
    index("broker_credentials_scope_account_idx").on(t.scope, t.accountName, t.revokedAt),
    /** At most one *active* row per `(scope, accountName)` — found missing
     * in review 2026-08-15: `storeCredential`'s own revoke-then-insert
     * transaction only serializes concurrent callers when an active row
     * already exists (the revoke's `UPDATE` takes a row lock the second
     * caller blocks on); two callers racing to store the *first* credential
     * for a name (no existing active row for either to revoke) could both
     * insert, leaving two simultaneously-active rows with no DB-level
     * invariant to prevent it. Same partial-unique-index pattern already
     * used above for `pipedream_connection_scopes` — `drizzle-kit generate`
     * produces the correct `CREATE UNIQUE INDEX ... WHERE` SQL for this
     * shape without hand-written migration SQL. */
    uniqueIndex("broker_credentials_active_unique_idx")
      .on(t.scope, t.accountName)
      .where(sql`${t.revokedAt} IS NULL`),
  ],
);

/**
 * A record of one model call's real dollar cost (plan 0005 Phase 3, usage
 * tracking half) — one org-wide pool, decided 2026-08-14, so this table
 * carries no per-person or per-domain breakdown column; every row's own
 * `kind` and `model` are enough to audit *where* the spend went without
 * needing a second axis this org chose not to track.
 *
 * `costUsd` is real, not estimated: the main-turn kind reads
 * `ResultEvent.usage.costUsd` verbatim from `@rocky-proxy/core`'s own
 * normalized field (Claude reports this directly; see that type's own doc
 * comment) — this codebase never computes a Sonnet/Haiku dollar figure by
 * hand from a pricing table for that path. The `classifier`/`embedding`
 * kinds *do* compute it, from real, sourced per-token rates
 * (`docs/research/platform-research.md`), since the cheap-model classifiers
 * and OpenAI embeddings calls report only raw token counts, not a
 * pre-computed cost.
 */
export const usageRecords = pgTable(
  "usage_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    model: text("model").notNull(),
    costUsd: real("cost_usd").notNull(),
    recordedAt: ts("recorded_at").notNull().defaultNow(),
  },
  (t) => [index("usage_records_org_recorded_idx").on(t.organizationId, t.recordedAt)],
);
