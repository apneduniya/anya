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
  ],

  // Operator decision, 2026-08-16: every tier gets every capability in the
  // catalog, flattened rather than differentiated by seniority — the
  // authorization axis is "does the tool exist at all," and every real
  // safety mechanism underneath it stays exactly as strict regardless of
  // who holds the key: `use_shell` is still unconditionally confirmation-
  // gated and sandboxed per call (agent/exec-sandbox.ts) whether it's held
  // by top_lead or member; `publish_social` is still a real, tracked write;
  // `manage_roles` is still bounded by `rank` below, never by the
  // capability alone — holding the key only means the tool exists, `rank`
  // decides what you may actually do with it. "Respecting the scope" is
  // this second axis, not a reason to withhold the first.
  //
  // `rank` (added the same day, `organization-profile.ts`'s own doc comment
  // has the full mechanism): every tier here defaulted to the DB schema's
  // own `role_tiers.rank` default (100) before this existed, because
  // nothing ever set it — which made `manage_roles` structurally inert
  // regardless of who held it, since no tier ever ranked below another.
  // Set explicit, distinct values now so it actually does something: lower
  // = more senior, matching this array's own top-to-bottom order.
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
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        ask_insight_full: true,
        notion_write: true,
        publish_social: true,
        event_admin: true,
        memory_promote: true,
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
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        ask_insight_full: true,
        notion_write: true,
        publish_social: true,
        event_admin: true,
        memory_promote: true,
        ask_rapport_memory: true,
        manage_roles: true,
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
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        ask_insight_full: true,
        notion_write: true,
        publish_social: true,
        event_admin: true,
        memory_promote: true,
        ask_rapport_memory: true,
        manage_roles: true,
        // Universal, same posture as ask_own_memory — the DM-privacy
        // protection is enforced inside the query itself
        // (archive/repository.ts), not by withholding this capability.
        ask_chat_history: true,
        use_shell: true,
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
