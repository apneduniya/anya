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

  roleTiers: [
    {
      // Org-wide (grants for this tier should be created with domainId: null).
      slug: "top_lead",
      name: "Top Lead",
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
};

export default profile;
