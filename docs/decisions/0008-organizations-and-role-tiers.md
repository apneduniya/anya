# 0008. Organizations, per-org domains, and fully custom role tiers

- **Status:** accepted
- **Date:** 2026-08-11

## Context

Anya was built assuming exactly one organization (a single GDG chapter) with a fixed 4-value role
(`organiser`/`core`/`member`/`unknown`, `agents/architecture/permissions-and-intents.md`). Two
requirements break both assumptions:

1. **Anya must work for any organization**, not just GDG, with memory/Notion/config scoped to
   that organization — while GDG's own structure is richer than "one flat role": a top lead, then
   **domains** (GDG's: web-dev, web3, iot, dsa, ai-ml — tech; creative, media, design, pr —
   non-tech), each with its own domain lead and a small core team, plus a large general-member
   population (students, tracked by year) with no domain at all.
2. **Cross-domain grants are real and expected**: a Web3 domain lead who also has design expertise
   should be able to hold design-lead-equivalent capability in the Design domain, without being
   Design's assigned lead. This is additive, not a replacement of their primary role.

Two forks were resolved with the user before any schema work started:

- **Deployment model**: self-deploy one Anya instance per organization (own process, own
  WhatsApp number, own database) — **not** one shared process serving multiple organizations.
  zaileys/Baileys can technically run multiple `Client` instances in one process, so the shared
  model was buildable, but it couples fate: a crash-loop protecting one org's WhatsApp account
  would also take down every other org's session, directly cutting against the existing
  "a dead process is safer than a crash-loop" principle (`agents/workflows/whatsapp-pairing.md`).
  `organizationId` still lives in the schema so a shared-deployment future isn't foreclosed — it
  just isn't the default.
- **Tier naming**: **fully custom per organization**, not a fixed shared enum. This was the
  non-default option — chosen deliberately over a simpler fixed 4-tier shape, because a genuinely
  different organization (a student club with "president/committee/volunteer", say) shouldn't be
  forced into GDG's naming to be representable.

Fully-custom tier names have one direct consequence: **capabilities can no longer be decided by
matching a tier's name.** `CAPABILITIES["organiser"]` has no meaning once tiers are arbitrary
per-org strings. Something has to replace name-matching as the source of truth for "what can this
tier actually do."

## Decision

**A fixed catalog of capability keys — what Anya can actually do, which does not change per
organization — with a fully custom, per-organization mapping of which tier holds which key.**

```
organizations         — one row per deployment's own org (slug, name, timezone)
domains               — per-organization data: slug, name, category (free-text label, unenforced)
role_tiers            — per-organization data: slug, name, capabilities (jsonb, keyed by the fixed catalog)
role_grants           — contactJid × domainId (nullable) × roleTierId, reason, grantedBy, revokedAt
```

`role_grants` is **multi-row per person by design** — this is what makes the cross-domain-helper
case free rather than a special case. A Web3 lead with design expertise is simply two rows: one
grant with `domainId: web3`, one with `domainId: design`. Nothing about the schema distinguishes
"primary" from "extra" access; the distinction was never load-bearing.

**Configuration is a typed profile, seeded once per deployment** — `config/organizations/*.ts`,
loaded by an idempotent seed script into the four tables above. This is the direct answer to "make
it a config.ts with enums, easy to select": the *shape* of a profile (domains + tiers +
capabilities) is fixed and typed in code, but its *contents* are data, loaded per deployment —
reconciling the "easy to configure" instinct with genuine per-organization flexibility, which a
literal hardcoded global enum could never have given.

**`organizationId` is added only to `organizations`, `domains`, `role_tiers`, and `role_grants` —
not retrofitted onto `messages`/`events`/`memories`/etc.** Under the self-deploy-per-org model, an
entire database already belongs to one organization implicitly; scoping every table would be
overhead with no present benefit. Revisit only if the shared-deployment model (rejected above) is
ever adopted.

## Consequences

**Easier:** a second organization is a new profile file plus a seed run — no schema change, no
redeploy of a shared instance, no risk to an existing organization's data. The cross-domain grant
case that prompted this ADR falls out of the schema for free.

**Harder / accepted:**

- **`agents/architecture/permissions-and-intents.md`'s `CAPABILITIES[role]` constant is obsolete**
  and must be superseded — capability resolution is now a DB read plus a set union across a
  contact's non-revoked grants (org-wide and domain-matching), not a switch on a role string. The
  page is updated in the same change as this ADR, not left to drift.
- **The capability *keys* are still a fixed, code-owned catalog** (`CapabilityKey` in
  `src/identity/capabilities.ts`) — this is not fully general in the way tier *names* now are, and
  deliberately so: Anya's actual features are finite and known in code; only the *mapping* from
  tier to feature is organization data. Adding a new capability key is still a code change.
- **Domain `category` is a free-text label, not an enforced grouping.** GDG's tech/non-tech split
  is informational, not something the system reasons about — a different organization may have no
  such grouping, a different one, or several overlapping ones.

## Alternatives considered

**Fixed 4-tier hierarchy (`top_lead`/`domain_lead`/`core`/`member`) shared across organizations,
domains still per-org data.** This was the recommended option and was rejected in favour of fully
custom tiers — the user's explicit call. Simpler (rank-ordering would have been sufficient, no
jsonb capability map needed), and remains the fallback if fully-custom tiers prove to be more
machinery than any real organization actually uses.

**Single shared deployment, multiple organizations, one process.** Rejected for the fate-coupling
reason above. `organizationId` on every table was the schema cost this would have required;
avoiding that cost now is the main reason not to build it speculatively.

**Rank-based capability model** (each tier gets an integer; higher rank implies a strict superset
of lower ranks' capabilities) instead of an explicit per-tier capability map. Rejected: a
cross-domain grant does not necessarily fit a strict linear ordering (a design-expert Web3 lead
might reasonably get *some* Design-lead capabilities and not others), and an explicit map handles
that without forcing a hierarchy assumption the real data may not satisfy.
