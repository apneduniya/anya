# Vendor Adapters: the anti-lock-in contract

Every external service in this system is expected to disappear, reprice, or get suspended. Research
§21 has the precedent: Proxycurl was the market-leading LinkedIn data API at $10M ARR and was gone
in under six months. ADR 0006 knowingly accepts vendor lock on the *publishing* path.

**The mitigation is entirely in code structure, so it has to be a hard contract rather than good
intentions.**

## The ports

| Port | Current adapters | Swap likelihood |
|---|---|---|
| `WhatsAppTransport` | `zaileys` | medium — ADR 0002 names its revisit triggers |
| `Publisher` | Upload-Post (IG, LinkedIn), X direct | **high** — ADR 0006 accepts vendor lock here |
| `ListeningProvider` | twitterapi.io, HikerAPI, ScrapeCreators | **high** — assume each dies |
| `TaskStore` | Notion MCP | low, but keep the seam |
| `MemoryStore` | Postgres | very low |

### Do NOT wrap `@rocky-proxy/sdk`

rocky-proxy **is already** the provider-agnostic abstraction over Claude Code and Codex — that is
its entire purpose. Adding an `AgentRuntime` port over it produces an abstraction over an
abstraction, which is how a codebase turns into lasagna. Depend on rocky-proxy's contracts
directly.

Avoiding lock-in does not mean abstracting everything. It means abstracting **exactly the things
whose replacement is plausible**, and the table above is that list.

## The seven rules

1. **No vendor type crosses a module boundary.** `insights/` must never import a HikerAPI type;
   `rules/` must never see a `zaileys` message. Enforce with an `oxlint` restricted-import rule —
   only files under `social/listen/hikerapi/` may import that SDK. A convention nobody can violate
   beats a convention everybody agrees with.

2. **The adapter owns the parse.** Each adapter holds its own zod schema for the vendor's response
   and returns the **domain type**. The parse *is* the boundary. A vendor changing a field name is
   a schema error inside one file, not a runtime `undefined` three modules away.

3. **One error taxonomy.** Adapters map every vendor failure onto a shared union:
   `RateLimited | Unauthorized | NotFound | VendorUnavailable | SchemaMismatch | Unknown`.
   Callers never see an HTTP status code or a vendor error string. Retry and degradation policy then
   lives in one place instead of being reimplemented per vendor.

4. **Declare capabilities; never throw `NotImplemented`.** Vendors genuinely differ — LinkedIn has
   no public hashtag search at all (research §19), and Composio's Discord toolkit cannot post
   (§15). So:

   ```ts
   interface ListeningProvider {
     readonly capabilities: { mentions: boolean; hashtagSearch: boolean; tagged: boolean }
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

7. **Archive the raw payload alongside the normalised row.** Store the vendor's raw response (or a
   compact sample plus a hash) with each cached mention. When a vendor dies, this is what lets you
   verify a back-fill from the replacement rather than trusting it blindly. Research §22 requires
   the cache; this makes the cache auditable.

## SOLID, applied concretely

Named principles are only useful when they cash out into a rule you can check.

| Principle | What it means here |
|---|---|
| **SRP** | The module table in `docs/architecture.md` §3 — each module has one "owns" and an explicit "must not". If a file needs a second "and" to describe, split it. |
| **OCP** | A new listening vendor is a **new directory plus one composition-root line**. Zero edits to `insights/`, `rules/`, or `scheduler/`. That is the test for whether OCP holds. |
| **LSP** | Rule 5. Adapters are substitutable only if a shared suite passes against all of them. The usual failure is one vendor returning partial data and the caller quietly special-casing it — capability flags (rule 4) exist to stop that. |
| **ISP** | Rule 4, plus keeping `Publisher` and `ListeningProvider` as separate ports. A fat `SocialProvider` would force every adapter to stub half its methods, and would put publish credentials structurally adjacent to read-only code — which rule 4 of `AGENTS.md` forbids. |
| **DIP** | Rule 6. `insights/` depends on the `ListeningProvider` port; adapters are injected. Consequence: `insights/` is testable with the `fake` adapter and no network. |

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
