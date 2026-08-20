/**
 * This chapter's real organization profile. Reconciled 2026-08-20 against
 * the live database (which already diverged from this file via ad-hoc
 * changes) rather than the other way around — this file is meant to be the
 * declarative source of truth, so it now matches what's actually seeded.
 *
 * Load with: `pnpm seed:org src/identity/organizations/chapter.ts`
 * (see scripts/seed-organization.ts). Safe to re-run after editing — the
 * seed is an upsert keyed by slug, not an insert-only script. Domains are
 * additive-only (removing one here never deletes it from the DB — see
 * `identity/seed-profile.ts`); `groups` DOES converge, deleting any
 * `chapter_groups` row this file no longer lists, so keep every real group
 * represented here.
 */
import type { OrganizationProfile } from "../organization-profile.js";

const profile: OrganizationProfile = {
  slug: "gdg-chapter",
  name: "GDG Chapter",
  timezone: "Asia/Kolkata",

  // Optional — contact JIDs of whoever set Anya up for this chapter. She may
  // address them as "Creator" in chat (agents/product/persona.md). Add your
  // own WhatsApp JID here once you know it (e.g. after your first message
  // arrives and gets logged), or leave empty:
  creatorContacts: ["918017806837@s.whatsapp.net"],

  domains: [
    { slug: "web-dev", name: "Web Development", category: "tech" },
    { slug: "web3", name: "Web3", category: "tech" },
    { slug: "iot", name: "IoT", category: "tech" },
    { slug: "dsa", name: "DSA", category: "tech" },
    { slug: "ai-ml", name: "AI/ML", category: "tech" },
    { slug: "creative-media", name: "Creative Media", category: "non-tech" },
    { slug: "design", name: "Design", category: "non-tech" },
    { slug: "pr", name: "PR", category: "non-tech" },
    { slug: "cyber-security", name: "Cyber Security", category: "tech" },
  ],

  // Operator decision, 2026-08-16, corrected the same day: a first pass
  // flattened every capability to every tier, and that was wrong —
  // corrected after the operator caught `manage_roles` (and, on the same
  // reasoning, `use_shell`) landing on `member`, the lowest tier, "it makes
  // zero sense." Restored to a differentiated model instead, matching what
  // this profile had before that flatten for every key it had already
  // deliberately restricted (`ask_insight_full`, `notion_write`,
  // `publish_social`, `memory_promote`, `ask_rapport_memory`) — **except
  // `event_admin`, corrected 2026-08-16 by code review**: an earlier version
  // of this comment listed `event_admin` alongside those as "restored",
  // which is wrong specifically for `domain_lead` — verified against the
  // true pre-flatten state, `domain_lead` never held it before. It's a real,
  // new grant (reasoned through inline where it's set, below), not a revert.
  // Three considered additions in total:
  // - `manage_roles`: this profile granted it to **nobody** before —
  //   almost certainly a template oversight (`gdg.example.ts`'s own
  //   copied shape) rather than a deliberate choice, since the feature it
  //   gates exists precisely so senior people don't need a script for
  //   every role change. Now granted to top_lead + domain_lead, safe to
  //   extend past top_lead only *because* `rank` below is now real — a
  //   domain_lead can only ever promote a tier strictly below their own
  //   *rank*. That bound is per-rank, not per-domain, though: a domain_lead
  //   granted org-wide (a real possibility, see the `event_admin` note
  //   below) can grant/revoke core/member roles in every domain, not just
  //   one — `role-authority.ts` treats an org-wide grant as matching any
  //   target domain, the same rule an org-wide top_lead grant relies on to
  //   work everywhere. Worth knowing before granting `domain_lead` org-wide
  //   on the assumption its reach stays domain-sized. Never member either
  //   way — the lowest tier granting roles to anyone makes no sense, the
  //   operator's own words.
  // - `use_shell`: also granted to nobody before, and left that way
  //   deliberately, not by oversight. Every call is confirmation-gated and
  //   sandboxed regardless of who holds it (agent/exec-sandbox.ts), but
  //   real shell execution across an entire student population is a much
  //   larger blast radius than a small leadership circle for a capability
  //   this codebase's own catalog already documents as its single
  //   highest-risk key. Start at top_lead only; widen later if it proves
  //   genuinely useful rather than granting broadly up front.
  //
  //   **Widened 2026-08-20, operator decision, explicitly against this
  //   comment's own "start narrow" advice above**: granted to every tier a
  //   real person currently holds (top_lead/domain_lead/core/member), not
  //   just top_lead — chosen with the WhatsApp-group prompt-injection
  //   exposure disclosed and understood at the time. `member` holding it is
  //   inert today (nobody currently has an explicit `member`-tier
  //   `role_grants` row — `resolveCapabilities` only unions from an actual,
  //   active grant), but takes effect the moment someone is granted one.
  // - `event_admin` on `domain_lead`: new, not restored (see above) —
  //   reasoned through where it's actually set, below.
  //
  // **ADR 0019, 2026-08-18**: the "already deliberately restricted" keys
  // named above included three — `ask_insight_full`, `notion_write`,
  // `publish_social` — that a capability audit found were checked nowhere
  // in the running code, alongside three more (`ask_status`,
  // `ask_own_memory`, `ask_insight_summary`) this profile had already
  // dropped from every tier but `top_lead`. All six are removed from the
  // catalog entirely now, so this profile no longer grants any of them —
  // not a further restriction, since none of the six ever gated anything
  // real to begin with. `event_admin` (real, and referenced throughout this
  // comment and below) was renamed to `organiser_scope` in the same ADR —
  // same key, same effect, a name that describes what it actually does
  // instead of an event-administration tool this codebase has never built.
  //
  // `rank`: see `organization-profile.ts`'s own `rank` doc comment for the
  // full mechanism (why it exists, what omitting it does on first insert vs.
  // a later reseed). This file's own contribution is just the concrete
  // values — kept even though `member` no longer holds `manage_roles`
  // itself, since `core`/`domain_lead`/`top_lead` still need real, distinct
  // ranks for the bound to mean anything between *them*.
  roleTiers: [
    {
      // Org-wide (grants for this tier should be created with domainId: null).
      slug: "top_lead",
      name: "Top Lead",
      rank: 10,
      capabilities: {
        organiser_scope: true,
        memory_promote: true,
        ask_rapport_memory: true,
        manage_roles: true,
        ask_chat_history: true,
        use_shell: true,
      },
    },
    {
      // Domain-scoped — one per domain, but a person can hold this tier in
      // more than one domain (a second role_grants row), which is exactly
      // the cross-domain-helper case ADR 0008 was written for.
      slug: "domain_lead",
      name: "Domain Lead",
      rank: 20,
      capabilities: {
        // Intent: a domain lead sees organiser-scope memory/workspace notes
        // relevant to their own domain, without needing top_lead every
        // time — `organiser_scope` itself has no domain concept in the
        // CapabilityKey catalog, so the actual scoping comes from granting
        // this tier with `tools/roles/`'s own `domain` parameter (this
        // profile's own "Domain-scoped" note on `domain_lead` above), not a
        // guarantee this key enforces on its own. Granting a domain_lead
        // org-wide (omitting that parameter) would give them
        // organiser_scope everywhere — a real, correct possibility, not a
        // mistake this comment should paper over.
        organiser_scope: true,
        ask_rapport_memory: true,
        manage_roles: true,
        ask_chat_history: true,
        use_shell: true,
      },
    },
    {
      // Domain-scoped — the small working team within a domain.
      slug: "core",
      name: "Core Member",
      rank: 30,
      capabilities: {
        ask_rapport_memory: true,
        ask_chat_history: true,
        use_shell: true,
      },
    },
    {
      // Org-wide, and the implicit default (§ identity/role.ts): the general
      // student population — no domain, no assumed role_grants row at all.
      slug: "member",
      name: "Member",
      rank: 40,
      capabilities: {
        // Universal — the DM-privacy protection is enforced inside the
        // query itself (archive/repository.ts), not by withholding this
        // capability.
        ask_chat_history: true,
        // Included for consistency with the other three tiers (2026-08-20
        // decision) — inert today since nobody currently holds an explicit
        // `member`-tier role_grants row; takes effect only if someone is.
        use_shell: true,
      },
    },
  ],

  // All three came from the discovery-mode log line / a fresh live sync (see
  // agents/workflows/whatsapp-pairing.md), not guessed. Order here is
  // meaningless — `getChapterGroups` keys by JID.
  //
  // **Corrected 2026-08-20**: the two-JID mapping this file previously had
  // was wrong, discovered live — `120363407134210481@g.us` was mislabeled
  // "Main Chapter Group" despite having only 4 participants; it's actually
  // AKM. The real main chapter group (`120363331133010350@g.us`, 51
  // participants, where the historical import's 4,271 messages and ~919
  // memories were re-scoped to) was missing from this list entirely until
  // now — found via real message-volume analysis and confirmed live by
  // Adarsh, not assumed. `DevX Sponsors` (8 participants) was also missing.
  //
  // **This list is not "the chapter's groups", it is "every group Anya
  // answers in for this organization"** — and those are deliberately not the
  // same thing here (operator decision, 2026-08-19). `AKM` and `DevX
  // Sponsors` are not the chapter's own general group; they're listed
  // because Anya should be usable from them, which is exactly what a
  // `chapter_groups` row grants.
  //
  // **Before adding another non-chapter group the same way**, four real
  // consequences — all traced to their call sites in code review, not
  // assumed. The first two are the ones that surprised the author of this
  // comment, which is why they are written down:
  //
  // 1. **Listing a group is a one-way door for DM access.** Membership in
  //    *any* group is what lets someone DM her at all
  //    (`handle-message.ts`'s `isFromKnownMemberDm`) — and that check calls
  //    `identity/sync.ts`'s `loadGroupMemberships`, which reads
  //    `group_participants` **without intersecting `chapter_groups`**.
  //    Deleting a line here therefore stops Anya answering *in* that group
  //    but does **not** revoke DM access for its members: the participant
  //    rows survive (`seed-profile.ts` converges `chapter_groups` only, and
  //    `group_participants.groupJid` is deliberately not an FK to it), so
  //    they keep reaching her in DM — with memory tools, `connect_app` and
  //    `create_automation`, all mounted for everyone — until someone
  //    hand-deletes those rows. Adding is reversible; the DM access it
  //    grants is not.
  // 2. **Everyone here bills the chapter's single org-wide budget.**
  //    `usage/cap.ts`'s cap is per `organizationId`, month-to-date,
  //    warn-then-block — there is no per-group or per-person pool. Personal
  //    chatter in a non-chapter group can therefore exhaust the cap and
  //    block Anya in the *chapter* group, mid-event.
  // 3. **A listed group becomes a bulk-role-grant target by label.**
  //    `roles-repository.ts`'s `resolveGroupTargetByLabel` scans every
  //    `chapter_groups` row for the org, so anyone holding `manage_roles`
  //    can say "give everyone in <label> core" and hit a non-chapter
  //    group's members. Bounded by that capability and by rank, not by
  //    whether the group is really part of the chapter.
  // 4. **Ambient scope does not leak, but a deliberate share still can.** A
  //    group-scoped memory or file stays pinned to its own group
  //    (`scope/types.ts`'s `group:<jid>`, plan 0001's D1 fix), and
  //    `visible.ts` bars `private`/`organisers` rows from every group — so
  //    nothing crosses on its own. But someone who is in *both* groups
  //    passes `scope/grants.ts`'s attenuation rule for both, and can
  //    knowingly `share` across them or point an automation's `postTarget`
  //    at the other one (`tools/automations/server.ts`).
  //
  // `label` is not just bookkeeping: `agent/context.ts` puts it verbatim
  // into the model's own group-context line, so it is kept short and plain
  // ("AKM", not "AKM (personal, not GDG)") — the fact that it isn't a GDG
  // group belongs in this comment, not in Anya's prompt, where she could
  // repeat it back to the room.
  groups: [
    { jid: "120363331133010350@g.us", label: "Main Chapter Group" },
    { jid: "120363407134210481@g.us", label: "AKM" },
    { jid: "120363411742566877@g.us", label: "DevX Sponsors" },
  ],
};

export default profile;
