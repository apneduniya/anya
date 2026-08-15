/**
 * This chapter's real organization profile — copied from `gdg.example.ts`'s
 * template shape. **Rename the name/slug/domains below to match your actual
 * chapter** before this is truly "real" rather than a working placeholder;
 * everything here is a reasonable starting structure, not a guess at your
 * chapter's actual details, which only you know.
 *
 * Load with: `pnpm seed:org src/identity/organizations/chapter.ts`
 * (see scripts/seed-organization.ts). Safe to re-run after editing — the
 * seed is an upsert keyed by slug, not an insert-only script.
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
  // creatorContacts: ["919800000000@s.whatsapp.net"],

  domains: [
    { slug: "web-dev", name: "Web Development", category: "tech" },
    { slug: "web3", name: "Web3", category: "tech" },
    { slug: "iot", name: "IoT", category: "tech" },
    { slug: "dsa", name: "DSA", category: "tech" },
    { slug: "ai-ml", name: "AI/ML", category: "tech" },
    { slug: "creative-media", name: "Creative Media", category: "non-tech" },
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

  // Deliberately omitted for now — leave WHATSAPP_GROUP_JID unset in .env,
  // pair via QR, and watch the logs: the first message from your real group
  // logs a "discovery mode" line with the real chatId. Add it here as a
  // `groups` entry once you have it, then re-run `pnpm seed:org` — see
  // agents/workflows/whatsapp-pairing.md's "Discovery mode" section.
  //
  // groups: [
  //   { jid: "120363000000000001@g.us", label: "Main Chapter Group" },
  // ],
};

export default profile;
