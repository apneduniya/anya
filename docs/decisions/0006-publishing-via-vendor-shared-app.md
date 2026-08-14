# 0006. Publish through the vendor's shared platform apps (Model A)

- **Status:** accepted; mechanism superseded 2026-08-14 (see note below) — the Model A *decision*
  still holds
- **Date:** 2026-08-10

> **2026-08-14 note:** the vendor providing Model A is now Pipedream ([ADR 0016](0016-pipedream-as-the-integration-broker.md)),
> reached through its own connect flow (`tools/connections/`, `tools/pipedream/`), not Upload-Post through a
> dedicated `social/publish/` module. `social/publish/`'s planned `Publisher` interface was removed
> the same day (`AGENTS.md`'s note) — redundant now that Pipedream's connections already give any
> connected app a real, per-account, scope-governed presence, social or otherwise. The reasoning
> below (shared rate limits, platform-level single point of failure, a permission ceiling, no
> connection portability) still applies; it just applies to Pipedream's shared app instead of
> Upload-Post's, and the mitigation is Pipedream's own connection model rather than a bespoke
> `Publisher` port.

## Context

Posting to Instagram and LinkedIn can go through either an aggregator's **own approved platform
apps** (Model A) or apps we register ourselves (Model B). Research §27 sets out the evidence that
Upload-Post is Model A. §2 and §17 set out what Model B would cost us: `instagram_business_basic`
plus `instagram_business_content_publish` via app review with screencasts (~2-4 weeks per
submission), and — for LinkedIn Pages — Community Management API access, which LinkedIn restricts to
*registered legal organizations* and explicitly denies to individuals. A GDG chapter is usually not
a registered legal entity, so Model B likely makes chapter-Page posting impossible outright.

Model A is not free of cost, it just relocates it. Four real downsides:

1. **Shared rate limits.** A shared app means competing for quota with the vendor's other
   customers. Documented precedent: Composio's LinkedIn guidance says the default OAuth app "is
   shared across users and has strict rate limits. Use your own OAuth app for production."
2. **Platform-level single point of failure.** If the platform suspends the *vendor's* app over
   another customer's behaviour, every customer stops posting simultaneously, with no warning and
   no failover.
3. **Permission ceiling.** Only the scopes the vendor's app was approved for are ever available.
   Composio hit exactly this on Instagram, where the managed app lacked comment-management
   permissions and their docs name "an owned Meta app" as the unblock path.
4. **No connection portability.** OAuth grants belong to the vendor's app, so changing vendor means
   re-authorising every account, and the vendor — not the chapter — holds the platform relationship.

## Decision

Use **Model A** for Instagram and LinkedIn publishing.

X remains **direct** on the official API: it has no approval gate at all, and Anya needs X
credentials anyway for mention reading, so there is nothing to delegate (research §17, §26).

Ask the vendor whether a **BYO-app upgrade path** exists — they document custom credentials for
YouTube, so the mechanism exists for at least one platform. A yes converts every downside above
from permanent to deferrable, which is the outcome worth having.

## Consequences

**Easier:** no Meta developer account, no app review, no screencasts, and — if the LinkedIn
deduction in §27 holds — chapter-Page posting without becoming a legal entity. Publishing can be
working within days instead of a month.

**Harder / accepted:** shared quota, a correlated outage mode we cannot mitigate, a scope ceiling,
and vendor lock **on the write path** — which is the half deliberately designed to be the reliable
one. That asymmetry is the real cost of this decision and is accepted knowingly.

**Committed to (superseded 2026-08-14):** ~~`social/publish/` keeps its `Publisher` interface with
per-platform adapters even though one vendor currently serves two platforms.~~ No bespoke interface
was ever built; Pipedream's own per-connection scope model (`tools/pipedream/scope.ts`) absorbs a
vendor-level suspension the same way this was meant to, without a second abstraction on top of it.

**Trigger to revisit:** hitting the scope ceiling, a shared-quota failure during an event push, or
a vendor-app suspension. Any of those means registering our own Meta app and accepting the review
timeline.

## Alternatives considered

**Model B — our own Meta and LinkedIn apps.** Better on quota, control, and portability, and the
only route to scopes the vendor lacks. Rejected for now on lead time (2-4 weeks per Meta
submission) and because LinkedIn Community Management access is likely unobtainable for an
unincorporated chapter. This is the fallback if a revisit trigger fires.

**Skip aggregators; post directly to all three.** Rejected: it is precisely Model B plus more code,
inheriting every approval requirement while also owning three sets of request plumbing and token
refresh.
