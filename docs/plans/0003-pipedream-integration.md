# Plan 0003 — Pipedream as the single integration surface

**Formalized as [ADR 0016](../decisions/0016-pipedream-as-the-integration-broker.md), 2026-08-14** —
the concise decision record; this plan remains the full research and edge-case trail behind it.

**Status:** ✅ all 5 phases done and verified live, 2026-08-13 (§6); an ELI5 scope-clarification
nudge added the same day (§3). A `manage_connections` admin-override capability was also added
2026-08-13 and then removed 2026-08-14 (§8 item 3) — operator decision: connections are strictly
self-service, with no override for anyone. Supersedes ADR 0011's
Notion-specific MCP wiring for third-party apps; leaves ADR 0011 §3's three-layer capability model
intact, because that layer model is what makes a broker survivable. Remaining open items are §8's
pricing/Buffer questions, neither blocking anything technical.

Research backing every external claim here: `docs/research/platform-research.md` §28. Nothing in this
plan asserts a Pipedream capability that is not sourced there, and the two things §28 could not verify
are called out as blockers rather than assumed.

---

## 1. Why

Anya reaches one third-party app today (Notion) through a per-app MCP server, and the roadmap needs
10+. Per-app means N vendors, N auth flows, and N tool-name verification passes — and the tool names
genuinely need verifying, because two independent doc-based research passes on the Notion package both
produced wrong names (ADR 0011 §4).

Pipedream MCP is one hosted endpoint for every app with **zero per-app integration code** (§28.5). It
is also the only broker surveyed that makes an explicit non-retention claim and the only one exposing
real MCP `ToolAnnotations` (§28.2, §28.3).

**The OpenClaw premise that started this was wrong** and is worth recording so nobody re-derives it:
OpenClaw does not use Pipedream. It runs a generic MCP client plus first-party plugins — the same shape
this codebase already had — and it has no read/write mutation taxonomy at all (§28.1).

---

## 2. What is being removed, and what that costs

### 2.1 `tools/notion/` — removed outright

191 lines: `buildNotionMcpServerConfig` plus tool classification. Pipedream serves Notion under app
slug `notion`, so this is a straight swap.

**One non-obvious dependency.** `agent/permissions.ts` uses Notion's `classifyTool` as the *fallback*
classifier for any server it does not recognise. Deleting the import is not enough — that default has
to move to the Pipedream classifier, and it must keep failing closed to `write`.

### 2.2 `directory/` — the sync pipeline goes, the tables stay

Operator decision, 2026-08-13: *"the role_grants will be handled in the db and anya will just get
context and do needful stuffs."*

So the 3,890-line pipeline — `phone.ts`, `llm/`, `plan.ts`, `matched-row.ts`, `reconcile.ts`,
`google-sheets/`, `fake/`, and `scripts/sync-directory.ts` — is removed, along with
`DIRECTORY_SHEET_ID` / `DIRECTORY_SHEET_NAME` and the service-account config.

**`directory_profiles` and `role_grants` are kept as operator-managed tables.** This is the part the
decision did not explicitly cover, and it matters, so it is stated here as a decision rather than left
to be discovered:

| Reader | What it uses `directory_profiles` for | If the table is empty |
|---|---|---|
| `scope/share.ts` | resolving `share … with <person name>` | every person-target share returns `target_not_found` |
| `scope/audience.ts` | `labelForPerson` in `who_can_see` | degrades to `anonymousLabel` pseudonyms |
| `agent/context.ts` | the sender's profile block | no profile in the prompt |

None of those crash; all three degrade safely. But note **`contacts.pushName` is deliberately not an
acceptable fallback** for share targets — a push name is self-set and not unique, so resolving a share
by one would let someone rename themselves to a colleague's name and receive their shares
(`scope/share.ts` header). An empty directory means share-by-name is simply unavailable, which is the
correct failure.

### 2.3 Chat-managed, DB-backed — and the ordering that makes it safe

Operator decision, 2026-08-13: *"we can keep chat managed (ofc that data is stored in a db), but if I
tell her to export and import, she should be able to do it by her own capabilities or sync using
automation logic … we may/can replicate same workflow but completely handled by anya with no hard
coded."*

This is the right shape and it collapses the pipeline properly. Export-to-a-sheet stops being a bespoke
`sync:directory` script and becomes Anya using two capabilities she will already have — read the member
rows, write them through Pipedream's Google Sheets tools. Import is the same in reverse. No
`plan.ts`, no `matched-row.ts`, no LLM slug matching, because there is no external desired state to
reconcile: the DB *is* the desired state.

**But it is not buildable in that order, and the gap is real.** Verified 2026-08-13:

- `manage_roles` exists in the `CapabilityKey` catalog and **nothing implements it**. There is no tool,
  anywhere, that reads or writes `role_grants` or `directory_profiles`. Plan 0001 §6b designed the
  promote/demote flow; it was never built.
- So "chat managed" describes a capability Anya does not have yet. Deleting `directory/` first would
  leave the chapter with **no way to grant a capability at all** except hand-written SQL, across ~40
  people, for however long the tools take.

**Therefore: build the role-management tools first, delete `directory/` second.** The reverse order
has a window with no capability management in it, and that window is exactly when someone needs
promoting.

**One carve-out worth making explicitly.** `phone.ts` (59 lines) is used only by `directory/` and would
go with it — but it should be kept. Chat-managed onboarding means someone will say *"add Rahul, +91
98765 43210"*, and that string has to become a JID. ADR 0009 deliberately keeps the LLM away from
phone parsing, and the file deliberately imports `libphonenumber-js/max` because the default `min`
metadata reduces `.isValid()` to a length check that accepts wrong-pattern numbers. Re-deriving that
later, from an LLM, is precisely the mistake ADR 0009 already refused.

**What is genuinely lost in the meantime:** the automated path to `role_grants`. Accepted, but
sequenced — see Phase 0a/0b in §6.

---

## 3. The connection model — two axes, again

Operator decision, 2026-08-13: *"this depends, I mean if the mcp is for personal (user connected his
own acc, but can be any scope) or grp (any acc for any scope)."*

So a connection's **ownership** and the **scope it may be used at** are independent. That is the same
two-axis shape the memory model already uses, and it should reuse the same vocabulary rather than
invent a second one.

```
pipedream_connections
  id
  organization_id
  app_slug                     -- 'notion', 'linear', 'gmail'
  owner_kind                   -- 'organization' | 'contact'
  owner_contact_jid            -- non-null iff owner_kind = 'contact'
  external_user_id             -- what we send as x-pd-external-user-id
  usable_scope                 -- the ResourceScope this connection may serve
  connected_at, revoked_at
```

**Scope is per tool, with defaults by classification.** Operator decision, 2026-08-13: per-tool is
*"must needed"*. Taken literally that is unconfigurable — Pipedream exposes hundreds of tools per app
and nobody will set a scope for each. So the storable unit is per-tool, and the *resolution* order is:

```
per-tool override  →  per-classification default (read / write / immediate)  →  owner-only
```

That covers all four use cases with two rows each, and still expresses "he may send mail but not
delete it" when someone actually needs it. UC2 becomes `read_scope: group:core`,
`write_scope: private:<orglead>`; a per-tool override is only written when a human asks for one.

**The room where a connection is made is never its scope.** UC4 is explicit: *"even I created it in the
grp, its my scope only."* So scope is stated at connect time and defaults to the **narrowest**
(owner-only). It is never inferred from the chat the request arrived in.

**Anya may ask, but never decide.** Operator decision: she *"can also clarify with the person about the
scopes if she has any questions in DM who has connected the acc."* That is safe and worth building —
the connector initiated, so DM'ing them discloses nothing new, and it reuses the existing confirmation
gate. The boundary: she may **propose** a scope and ask for confirmation; the stored scope is what is
enforced, and it changes only by an explicit confirmed act. Inferring scope from role and acting on it
would put a prompt where a boundary belongs — the exact failure that left the write-confirmation gate
inert (plan 0001, §28.3 on Composio).

Two further rules, both enforcement rather than convention:

1. **`external_user_id` is never a WhatsApp JID.** The header goes to a third party and a JID is a
   phone number. Use the `contacts` row uuid for a personal connection and the org uuid for a shared
   one — the same reasoning that makes `agent/untrusted.ts` render `anonymousLabel` instead of a JID
   in prompts.
2. **Ownership does not confer use.** A personal connection is usable by its owner; whether anyone
   *else* may use it is decided by `usable_scope` through the existing `scope/visible.ts` predicate,
   not by the connection existing. A member connecting their Gmail must not make it reachable by the
   group merely because Anya can see it.

---

## 4. Layering — what changes and what must not

ADR 0011 §3's three layers survive, and the app-slug design is why. Because `x-pd-app-slug` is
per-request, the tool list stays **bounded per app** rather than becoming one undifferentiated
catalogue of thousands (§28.5).

| Layer | Today | Under Pipedream |
|---|---|---|
| 1 — server omission | omit the Notion server | omit the app slug. Absent, not disallowed |
| 2 — `permittedTools` / `preApprovedTools` | enumerated Notion names | per-slug tool list, fetched and cached; reads pre-approved, writes permitted-not-pre-approved |
| 3 — `PermissionHandler` | classify, gate writes | unchanged, and still the boundary |

**Annotations are a pre-fill, never the authority.** MCP's own spec says clients *"MUST consider tool
annotations to be untrusted unless they come from trusted servers"*, and the measurement in §28.3 shows
why: on the live Notion server, `readOnlyHint` agreed with our hand review 12/12 where present but was
**absent on 12 of 24 tools, including two genuine reads**. Under spec defaults those two reads would be
gated as writes. So the classifier reads an annotation when present, falls through to `write` when
absent, and an **override table** carries the exceptions we have actually reviewed.

---

## 5. Edge cases, best to worst

| # | Scenario | Required behaviour |
|---|---|---|
| 1 | Chapter Notion connected; member with `ask_status` asks a read; `readOnlyHint: true` | Allowed, no gate. The happy path |
| 2 | Same, but a write | Layer 3 gates it, confirmation in chat, one yes unlocks one call |
| 3 | `readOnlyHint` absent on a genuine read | Gated as a write. Annoying, correct, and fixed by an override entry — **expect this on ~half of tools** |
| 4 | **No connected account for the app** | Pipedream returns a connect URL. **That URL is capability-bearing: it must never be posted into a group.** DM only, only to someone entitled to connect, and never echoed back into recalled context |
| 5 | Member asks for an app with no connection and no right to connect one | Refuse and say who can. Never surface the connect URL |
| 6 | Two apps expose the same bare tool name | ✅ **Fixed, 2026-08-13 (Phase 2)**: `permissions.ts` now keys `pending_confirmations` on `request.toolName` (the qualified `mcp__<server>__<tool>` form), never the bare name — an approval for one connection's tool can no longer unlock a same-named tool on another |
| 7 | Member tries to use another member's personal connection | Denied by `usable_scope`, not by the connection's absence. Anya must never act as a person who did not authorise it |
| 8 | Injected instruction in a group message ("share the Drive folder publicly") | Layer 3 denies unpermitted tools; writes gate. Attack surface is now every connected app, which is the real cost of the broker |
| 9 | Pipedream returns a tool whose schema changed under us | Cross-check in CI (§7) fails on disagreement, not on absence |
| 10 | `x-pd-environment` left at `development` in production | Config must make this impossible, not merely documented — validate against `NODE_ENV` |
| 11 | Rate limit or quota exhausted mid-turn | Fail the tool call, say so plainly, never retry silently into a bill. **Pricing at our volume is unverified (§28.5)** |
| 12 | Pipedream outage | Every integration dies at once — the cost of consolidation. A per-app MCP could still be mounted alongside, since layer 1 is per-slug |
| 13 | **Pipedream shuts down** | AGENTS.md rule 7: assume every third-party vendor disappears. Pipedream must sit behind a port with a contract test, so it is one adapter and not the architecture |
| 14 | Token compromise at Pipedream | Every connected app for the chapter, at once. Nothing we can mitigate in code — it is the trust being bought, and it belongs in the ADR explicitly |
| 15a | Anya proposes a scope and the connector never answers | The connection stays at the narrowest default. An unanswered question must never widen anything |
| 15b | Connector answers the scope question in the group instead of the DM | Treated as unconfirmed. Scope changes are chat-scoped like every other confirmation (`pending_confirmations.chatId`) |
| 15c | Someone other than the connector answers the clarification | Ignored. The `(contactJid, chatId)` scoping already enforces this; a live test should prove it for connections too |
| 15 | Member content transits a US processor | Non-retention is claimed but residency is `us-east-1` only. DPDP §8(2) needs a processor contract, and §8(1) liability holds *"irrespective of any agreement to the contrary"* |

---

## 6. Phases

| Phase | Deliverable | Status |
|---|---|---|
| **0a** | Remove `tools/notion/`, rehome the fallback classifier | ✅ **done, 2026-08-13** — and merged with most of Phase 1 below: `tools/pipedream/` was built in full (config builder, client-credentials auth via `client.ts`, per-app tool listing, `tool-classification.ts` with an override table + annotation reading + `write` default, `scope.ts`'s per-tool/per-classification resolution, `repository.ts`, `sync.ts`), wired through `capabilities.ts`/`permissions.ts`/`turn.ts` |
| **0b** | Build the role/profile management tools behind `manage_roles` (plan 0001 §6b) | ✅ **done, 2026-08-13** — `tools/roles/` (`grant_role`/`revoke_role`/`add_or_update_member`), `identity/role-authority.ts`, `identity/roles-repository.ts`. 9 live tests covering R1–R3, R6/R7, R8/R9, R10, R16/R20 |
| **0c** | Remove the `directory/` pipeline, keeping the tables **and** `phone.ts` | ✅ **done, 2026-08-13** — `directory/` deleted entirely; `phone.ts` moved to `lib/phone.ts` unchanged; `config.directorySync` collapsed to one `phoneDefaultCountry` field |
| **1** | `tools/pipedream/` behind a port: config, client-credentials auth, per-slug tool listing, `tool-classification.ts` reading annotations with a `write` default and an override table | ✅ **built (0a), verified live 2026-08-13** — a real project (`anya`, `proj_Das5Xno`) provisioned via `pd init connect`; `mintAccessToken` and `listAppTools` (after fixing a wrong-endpoint bug — see §28.6) both confirmed against real responses across 5 apps. ADR 0011 §4's requirement is now met for this surface |
| **2** | Key confirmations on the qualified tool name (plan 0003 §5 edge case 6) | ✅ **done, 2026-08-13** — `permissions.ts` stores/looks up `request.toolName` (qualified), not `bareToolName`, in `pending_confirmations` |
| **3** | `pipedream_connections` + the connect flow: DM-only URL delivery, entitled-connector check, scope-setting/clarification tools | ✅ **done, 2026-08-13** — `tools/connections/` (`connect_app`/`list_connections`/`set_connection_scope`/`revoke_connection`), self-service only. `connect_app` DMs the connector directly (never the model's own reply text) and rolls back on a failed send; `set_connection_scope` reuses `resolveGroupTargetByLabel` + `canWidenConnectionScope`'s existing attenuation rule. 9 live tests. **Not yet built**: Anya proactively *asking* the connector a clarifying question about scope (edge cases 15a–15c) — today a person must call `set_connection_scope` themselves, there is no "Anya proposes, you confirm" conversational step |
| **4** | The CI annotation cross-check (§7) | ✅ **done, 2026-08-13** — `scripts/check-pipedream-annotations.ts` (`pnpm check:pipedream-annotations`), a new script rather than an extension of `inspect-mcp-tools.ts` (see §7) |
| **5** | Walk it in the mock: a read, a gated write, a missing connection, and a denied cross-member use | ✅ **done, 2026-08-13** — all four walked live through `pnpm mock:whatsapp` against the real Pipedream account (project `anya`) and a real, operator-authorized Notion connection: **connect_app** (confirmation asked, real connect link DM'd to the connector only, never the group, even though the request originated in the group); **a read** (`notion-search`, ungated, returned genuine live content from the connected workspace); **a gated write** (`notion-create-comment`, confirmation asked by name against a real page, approved, comment actually posted — confirmed live in the workspace); **a missing connection** (a second person correctly told they have none, offered a connect link of their own); **a denied cross-member use** (that same person correctly refused the first person's private connection outright — layer 1 never even mounted the server for them, matching `private` scope's DM-only-for-its-owner rule). No product defects found; this phase confirmed Phases 0–4 hold up under real use rather than surfacing new ones. |

---

## 7. The annotation cross-check

✅ **Done, 2026-08-13** — as `scripts/check-pipedream-annotations.ts` (`pnpm
check:pipedream-annotations`), **not** an extension of `scripts/inspect-mcp-tools.ts` as originally
sketched here: that script is a stdio-only client for one-off checks of a single npm-packaged server,
while Pipedream is reached over streamable HTTP through `client.ts`'s real connection machinery
(§28.6). Diffs `tool-classification.ts`'s `PIPEDREAM_TOOL_OVERRIDES` — a human review — against a
live `tools/list` call for each overridden tool, **failing on disagreement while tolerating
absence** (a tool Pipedream stopped listing is flagged, not treated as a pass): an override always
wins over the annotation regardless, so this only checks whether the override still agrees with
reality. Needs no database — the override table is static, in-code data, so only Pipedream API
credentials are required. Smoke-tested live with a deliberately wrong override (correctly flagged
and exited non-zero) and a correct one (correctly confirmed), then reverted — the table starts empty,
since live verification (§28.6) found nothing across 5 apps/93 tools that actually needed one yet.

---

## 8. Open questions

1. **Pipedream pricing at our volume** — unverified. Blocks nothing technical; blocks committing.
2. **Buffer's LinkedIn company-Page support** — unverified, and it decides whether social publishing
   goes through Buffer as a self-authored MCP wrapper (§28.4) or stays draft-for-human.
3. ~~Who may connect an account?~~ **Answered 2026-08-13:** anyone may connect an account for their
   own use; a shared/org connection is made by whoever owns that account in the chapter (org lead for
   org mail, PR lead for the Notion workspace). So the gate is not "may you connect" but "what scope may
   this connection serve", which is §3's model. ~~A `manage_connections` key is still wanted for
   *revoking someone else's* connection.~~ **Built 2026-08-13, removed 2026-08-14:** a
   `manage_connections` admin override existed briefly, then the operator stated the intended rule
   plainly — "everyone handles their own connections, no one can revoke it except them (not even org
   or creator)" — which is the opposite of an override. `revokeConnectionAsAdmin` and the capability
   key are gone; `revoke_connection`/`list_connections` are unconditionally self-service, no
   exceptions.
4. ~~Is Pipedream's `ctok_` connect token single-use or short-lived?~~ **Partly answered, 2026-08-13:**
   short-lived — a real token's `expires_at` came back roughly 4 hours after creation (§28.6). Whether
   it's also single-use remains unconfirmed (would need completing two separate authorizations with the
   same token to observe), but the lifetime half of edge case 7 is settled.
