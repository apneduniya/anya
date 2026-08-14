# Vendor Adapters: the anti-lock-in contract

Every external service in this system is expected to disappear, reprice, or get suspended. Research
§21 has the precedent: Proxycurl was the market-leading LinkedIn data API at $10M ARR and was gone
in under six months.

**The mitigation is entirely in code structure, so it has to be a hard contract rather than good
intentions.**

## The ports

| Port | Current adapters | Swap likelihood |
|---|---|---|
| `WhatsAppTransport` | `zaileys` | medium — ADR 0002 names its revisit triggers |
| `Embedder` (ADR 0014) | OpenAI `text-embedding-3-small`, `fake` for tests | medium — a local model is the named revisit path in ADR 0014 |
| `AttachmentStore` | Cloudflare R2 (`attachments/r2.ts`, S3-compatible) | low |

`src/memory/repository.ts` talks to Postgres directly with no port abstraction — there is no
`MemoryStore` interface anywhere in the code; an earlier version of this table named one that was
never actually built. Postgres itself is the one dependency in this codebase not behind a port at
all (ADR 0004's own posture: swap likelihood "very low" for the database itself), which is why nothing
needed one.

No dedicated `TaskStore` port was ever built — Notion access goes through the same generic
Pipedream connection every other third-party app does (`tools/pipedream/`), not a named
Notion-specific interface. If that changes, add a real row here rather than reviving this one.

`Publisher`/`ListeningProvider` (Upload-Post, twitterapi.io, HikerAPI, ScrapeCreators — ADR 0006)
were the originally planned publish/listen ports; both were removed 2026-08-14 alongside
`social/publish/`, `social/listen/`, and `insights/` (`AGENTS.md`'s note) in favour of going through
Pipedream's own connect flow directly (`tools/connections/`, `tools/pipedream/`) — one broker
already handles the vendor-swap risk this table exists to name, for any app, not just social ones.

### Do NOT wrap `@rocky-proxy/sdk`

rocky-proxy **is already** the provider-agnostic abstraction over Claude Code and Codex — that is
its entire purpose. Adding an `AgentRuntime` port over it produces an abstraction over an
abstraction, which is how a codebase turns into lasagna. Depend on rocky-proxy's contracts
directly.

### Do NOT wrap `@modelcontextprotocol/sdk` either

Same reasoning as rocky-proxy, for the same structural reason: it's the serving framework every
self-authored MCP tool server in this codebase (`tools/memory/server.ts`, `tools/archive/server.ts`,
`tools/roles/server.ts`, `tools/connections/server.ts`, `tools/automations/output-server.ts`,
`tools/browser/server.ts`, `tools/workspace/server.ts`) is built directly on top of, not a
swappable vendor this codebase talks *to* — it's absent from the swap-likelihood table above on
purpose. `.oxlintrc.json` briefly carried a `no-restricted-imports` entry for it (found in review
2026-08-15: the entry only matched the bare specifier `@modelcontextprotocol/sdk`, never any real
import, which is always a subpath like `@modelcontextprotocol/sdk/server/mcp.js` — so the rule had
never actually fired against any of the 21 real files that import it, and only 2 of them were even
listed as allowed exceptions). Removed rather than mechanically fixed (oxlint's glob `patterns`
option could have matched the subpaths) — the restriction was the wrong shape for this dependency
in the first place, the same call already made for `@rocky-proxy/sdk` above.

Avoiding lock-in does not mean abstracting everything. It means abstracting **exactly the things
whose replacement is plausible**, and the table above is that list.

## The seven rules

1. **No vendor type crosses a module boundary.** `tools/pipedream/` must never import a raw
   Pipedream SDK type past its own parse boundary; `rules/` must never see a `zaileys` message.
   Enforce with an `oxlint` restricted-import rule — only files under `transport/zaileys/` may
   import that SDK. A convention nobody can violate beats a convention everybody agrees with.

2. **The adapter owns the parse.** Each adapter holds its own zod schema for the vendor's response
   and returns the **domain type**. The parse *is* the boundary. A vendor changing a field name is
   a schema error inside one file, not a runtime `undefined` three modules away.

3. **One error taxonomy.** Adapters map every vendor failure onto a shared union:
   `RateLimited | Unauthorized | NotFound | VendorUnavailable | SchemaMismatch | Unknown`.
   Callers never see an HTTP status code or a vendor error string. Retry and degradation policy then
   lives in one place instead of being reimplemented per vendor.

4. **Declare capabilities; never throw `NotImplemented`.** Vendors genuinely differ — LinkedIn has
   no public hashtag search at all (research §19), and Composio's Discord toolkit cannot post
   (§15). Real example, already built: `transport/types.ts`'s `TransportCapabilities` —

   ```ts
   interface TransportCapabilities {
     readonly pollDecoding: boolean;
     readonly buttons: boolean;
     readonly pairingCodeAuth: boolean;
     readonly fetchHistory: boolean;
     readonly groupAdminFlags: boolean;
     readonly stickers: boolean;
     readonly attachments: boolean;
     readonly deleteForEveryone: boolean;
     // methods present only for declared capabilities
   }
   ```

   Callers check the flag. This is Interface Segregation doing real work: an adapter is never forced
   to stub a method it cannot support, and the caller never discovers a gap via an exception.

5. **Substitutability is proven by a shared contract test.** One `describe.each` suite that **every**
   adapter for a port must pass — same normalised output shape, same error taxonomy, same behaviour
   on empty results. Plus a `fake` adapter per port for unit tests and `ANYA_DRY_RUN`. Without a
   contract suite, "swappable" is an aspiration; with one, it is a passing test.

6. **Vendors are selected in exactly one file.** `src/index.ts` (the composition root) reads config
   and constructs adapters. Nothing else knows which vendor is active — no `if (vendor === 'x')`
   anywhere else in the tree. Adding a vendor is a new directory plus one line at the root.

7. **Archive the raw payload alongside the normalised row, for any locally cached table a listening
   adapter feeds.** Store the vendor's raw response (or a compact sample plus a hash) alongside it.
   When a vendor dies, this is what lets you verify a back-fill from the replacement rather than
   trusting it blindly. (The `mentions` table this rule was originally written around is gone —
   removed 2026-08-14 alongside `insights/`, see `AGENTS.md`'s `src/social/listen/` note — but the
   rule still applies to whatever, if anything, replaces it.)

## SOLID, applied concretely

Named principles are only useful when they cash out into a rule you can check.

| Principle | What it means here |
|---|---|
| **SRP** | The module table in `docs/architecture.md` §3 — each module has one "owns" and an explicit "must not". If a file needs a second "and" to describe, split it. |
| **OCP** | A new listening vendor is a **new directory plus one composition-root line**. Zero edits to `rules/` or `scheduler/`. That is the test for whether OCP holds. |
| **LSP** | Rule 5. Adapters are substitutable only if a shared suite passes against all of them. The usual failure is one vendor returning partial data and the caller quietly special-casing it — capability flags (rule 4) exist to stop that. |
| **ISP** | Rule 4, plus `tools/pipedream/scope.ts`'s per-classification (read/write/immediate) resolution rather than one fat "can this connection do things" flag — a connection scoped to read never structurally sits adjacent to write authority, which rule 4 of `AGENTS.md` forbids. (The originally planned `Publisher`/`ListeningProvider` split made the identical point for social specifically; both ports were removed 2026-08-14 — `AGENTS.md`'s note — in favour of Pipedream's own scope model covering it generally.) |
| **DIP** | Rule 6. `agent/turn.ts` depends on `WhatsAppTransport` and on Pipedream's connect flow through injected ports, never a concrete vendor import; adapters (and the fake transport) are injected. Consequence: `agent/`'s own tests run with `fake/` and no network. |

## DRY, honestly

DRY is the principle most often over-applied, and over-application is worse than the duplication it
removes.

**DRY applies to knowledge, not to shape.** One fact, one place: the capability matrix, the error
taxonomy, the WhatsApp formatting rules, the timezone. Those must never be duplicated — a second
copy will drift and the drift will be a bug.

**Two adapters that merely look similar are not duplication.** twitterapi.io and HikerAPI will have
comparable shapes and entirely different semantics, and a premature `BaseVendorClient` to unify them
buys a small saving now for a lock-in later — every future vendor must then fit a shape derived from
the first two. Duplication is cheaper than the wrong abstraction.

So: **share the normalisation target and the error taxonomy; do not share the client.** Extract a
helper only after the third real occurrence, and only when the three genuinely encode the *same
decision* rather than the same syntax.

## Checklist for adding a vendor

- [ ] New directory under the relevant port
- [ ] zod schema for the vendor response, owned by that directory
- [ ] Maps to the shared domain type and the shared error union
- [ ] `capabilities` declared honestly, including the `false` values
- [ ] Passes the port's contract test suite unmodified
- [ ] Registered in the composition root; no branching anywhere else
- [ ] Raw-payload archival wired
- [ ] `oxlint` restricted-import boundary added for its SDK
- [ ] Research doc updated with pricing/limits and a verification date
