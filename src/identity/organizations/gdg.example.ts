/**
 * An example GDG chapter profile — copy this file, rename it, and edit the
 * contents for your own chapter. Nothing here is chapter-agnostic except the
 * *shape* (`OrganizationProfile`); the domains, tier names, and capability
 * mappings below are this one chapter's choices, not defaults Anya assumes.
 *
 * Load with: `pnpm seed:org src/identity/organizations/gdg.example.ts`
 * (see scripts/seed-organization.ts). Safe to re-run after editing — the
 * seed is an upsert keyed by slug, not an insert-only script.
 */
import type { OrganizationProfile } from "../organization-profile.js";

const profile: OrganizationProfile = {
  slug: "gdg-example",
  name: "GDG Example Chapter",
  timezone: "Asia/Kolkata",

  // Optional — contact JIDs of whoever set Anya up for this chapter. She may
  // address them as "Creator" in chat (agents/product/persona.md). Leave
  // empty/omitted if nobody should get the honorific:
  // creatorContacts: ["919800000000@s.whatsapp.net"],

  domains: [
    { slug: "web-dev", name: "Web Development", category: "tech" },
    { slug: "web3", name: "Web3", category: "tech" },
    { slug: "iot", name: "IoT", category: "tech" },
    { slug: "dsa", name: "DSA", category: "tech" },
    { slug: "ai-ml", name: "AI/ML", category: "tech" },
    { slug: "creative", name: "Creative", category: "non-tech" },
    { slug: "media", name: "Media", category: "non-tech" },
    { slug: "design", name: "Design", category: "non-tech" },
    { slug: "pr", name: "PR", category: "non-tech" },
  ],

  // `rank` (added 2026-08-16, code review — see `organization-profile.ts`'s
  // own `rank` doc comment for the full mechanism): every tier below
  // defaults to the schema's own `role_tiers.rank` (100) if this is
  // omitted, which makes `manage_roles` structurally inert regardless of
  // who holds it, since no tier would ever rank below another. None of
  // these four tiers grant `manage_roles` in this template, so nothing
  // changes today — but a chapter that copies this file and later adds
  // `manage_roles` to a tier (the natural next step once chat-driven role
  // granting is wanted) needs these values already in place, or it silently
  // reproduces the exact bug `chapter.ts` had before this field existed.
  roleTiers: [
    {
      // Org-wide (grants for this tier should be created with domainId: null).
      slug: "top_lead",
      name: "Top Lead",
      rank: 10,
      capabilities: {
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        ask_insight_full: true,
        notion_write: true,
        publish_social: true,
        event_admin: true,
        memory_promote: true,
        ask_rapport_memory: true,
        ask_chat_history: true,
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
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        ask_insight_full: true,
        notion_write: true,
        ask_rapport_memory: true,
        ask_chat_history: true,
      },
    },
    {
      // Domain-scoped — the small working team within a domain.
      slug: "core",
      name: "Core Member",
      rank: 30,
      capabilities: {
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        notion_write: true,
        ask_rapport_memory: true,
        ask_chat_history: true,
      },
    },
    {
      // Org-wide, and the implicit default (§ identity/role.ts): the general
      // student population — no domain, no assumed role_grants row at all.
      slug: "member",
      name: "Member",
      rank: 40,
      capabilities: {
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        // Universal, same posture as ask_own_memory — the DM-privacy
        // protection is enforced inside the query itself
        // (archive/repository.ts), not by withholding this capability.
        ask_chat_history: true,
      },
    },
  ],

  // Optional — every WhatsApp group Anya listens in (ADR 0013). Left out
  // here because the JIDs below are necessarily fake: get your real ones by
  // starting Anya with `WHATSAPP_GROUP_JID` unset and reading the
  // "discovery mode" log line each group logs on its first message.
  //
  // Unlike `domains` and `roleTiers` above, this list is the *complete*
  // desired set: deleting an entry and re-running `pnpm seed:org` removes
  // that group's row, so Anya actually stops answering there (after a
  // restart). Omitting the key entirely, as this file does, manages no
  // groups at all and leaves any existing rows untouched.
  //
  // groups: [
  //   // Org-wide — no domainSlug. `audienceTiers` is tone context only
  //   // (agent/context.ts), never an access check.
  //   {
  //     jid: "120363000000000001@g.us",
  //     label: "Core Team",
  //     audienceTiers: ["top_lead", "domain_lead", "core"],
  //   },
  //   // Domain-scoped — must match one of `domains[].slug` above, or the
  //   // seed fails loudly rather than writing a group scoped to nothing.
  //   {
  //     jid: "120363000000000002@g.us",
  //     label: "Web3 Team",
  //     domainSlug: "web3",
  //     audienceTiers: ["domain_lead", "core"],
  //   },
  //   { jid: "120363000000000003@g.us", label: "GDG Members" },
  // ],
};

export default profile;
