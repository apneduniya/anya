# Plan 0003 — Pipedream as the single integration surface

**Status:** proposed, 2026-08-13. Supersedes ADR 0011's Notion-specific MCP wiring for third-party
apps; leaves ADR 0011 §3's three-layer capability model intact, because that layer model is what
makes a broker survivable.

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

**What is genuinely lost:** the only automated path to `role_grants`. There is no chat-driven promote
flow yet (plan 0001 §6b is designed, not built), so until there is, capability changes are DB edits.
That is the accepted cost.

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

Two rules follow, and both are enforcement rather than convention:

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
| 6 | Two apps expose the same bare tool name | **Already a latent bug**: `permissions.ts` keys confirmations on the *unqualified* name. Harmless with three servers, reachable with thirty. **Must be fixed to key on the qualified name before more apps land** |
| 7 | Member tries to use another member's personal connection | Denied by `usable_scope`, not by the connection's absence. Anya must never act as a person who did not authorise it |
| 8 | Injected instruction in a group message ("share the Drive folder publicly") | Layer 3 denies unpermitted tools; writes gate. Attack surface is now every connected app, which is the real cost of the broker |
| 9 | Pipedream returns a tool whose schema changed under us | Cross-check in CI (§7) fails on disagreement, not on absence |
| 10 | `x-pd-environment` left at `development` in production | Config must make this impossible, not merely documented — validate against `NODE_ENV` |
| 11 | Rate limit or quota exhausted mid-turn | Fail the tool call, say so plainly, never retry silently into a bill. **Pricing at our volume is unverified (§28.5)** |
| 12 | Pipedream outage | Every integration dies at once — the cost of consolidation. A per-app MCP could still be mounted alongside, since layer 1 is per-slug |
| 13 | **Pipedream shuts down** | AGENTS.md rule 7: assume every third-party vendor disappears. Pipedream must sit behind a port with a contract test, so it is one adapter and not the architecture |
| 14 | Token compromise at Pipedream | Every connected app for the chapter, at once. Nothing we can mitigate in code — it is the trust being bought, and it belongs in the ADR explicitly |
| 15 | Member content transits a US processor | Non-retention is claimed but residency is `us-east-1` only. DPDP §8(2) needs a processor contract, and §8(1) liability holds *"irrespective of any agreement to the contrary"* |

---

## 6. Phases

| Phase | Deliverable | Exit criteria |
|---|---|---|
| **0** | Remove `tools/notion/`, remove the `directory/` pipeline, keep both tables, rehome the fallback classifier | Suite green; share-by-name degrades to `target_not_found` rather than throwing |
| **1** | `tools/pipedream/` behind a port: config, client-credentials auth, per-slug tool listing, `tool-classification.ts` reading annotations with a `write` default and an override table | Tool names verified **by connecting and listing**, never from docs (ADR 0011 §4) |
| **2** | **Fix edge case 6** — key confirmations on the qualified tool name | A same-named write tool on two servers needs two separate approvals |
| **3** | `pipedream_connections` + the connect flow: DM-only URL delivery, entitled-connector check, `usable_scope` enforcement | Edge cases 4, 5, 7 covered by live tests |
| **4** | The CI annotation cross-check (§7) | Fails on disagreement, tolerates absence |
| **5** | Walk it in the mock: a read, a gated write, a missing connection, and a denied cross-member use | Verified conversationally, not only by test — every test-only item on plan 0001 turned out to have a defect the test could not see |

---

## 7. The annotation cross-check

`scripts/inspect-mcp-tools.ts` currently captures only `name`, `description`, and `inputSchema`.
Extend it to record `annotations` and diff them against the classification table, **failing on
disagreement while tolerating absence**. §28.3's measurement is the baseline: 12/12 agreement where
present is what makes this a useful regression test rather than noise.

---

## 8. Open questions

1. **Pipedream pricing at our volume** — unverified. Blocks nothing technical; blocks committing.
2. **Buffer's LinkedIn company-Page support** — unverified, and it decides whether social publishing
   goes through Buffer as a self-authored MCP wrapper (§28.4) or stays draft-for-human.
3. **Who may connect an account?** Presumably a capability (`manage_connections`), but it is not in the
   `CapabilityKey` catalog yet and edge cases 4 and 5 both depend on it.
