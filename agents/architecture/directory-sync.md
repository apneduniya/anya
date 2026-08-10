# Directory Sync: People Data, End to End

How a messy, human-edited Google Sheet becomes Anya's knowledge of who's who — and every case,
best to worst, this has to survive without corrupting `role_grants` or inventing a fact. Design
rationale and rejected alternatives: `docs/decisions/0009-directory-sync.md`.

## Pipeline

```
DirectorySource.fetchRows()          src/directory/google-sheets/ (only file that imports
        │                             google-spreadsheet — oxlint-enforced)
        ▼
RawDirectoryRow[]                    header-mapped, not positional — Google's own API
        │                             omits trailing empty cells, never assume row.length
        ▼
phone.ts: libphonenumber-js/max      deterministic. Never throws — unparseable → null,
        │                             flagged, never guessed at.
        ▼
normalise.ts: one batched            given the org's ACTUAL domain + role-tier slugs.
Claude Sonnet call                   Structured output (messages.parse + zodOutputFormat)
        │                             constrains the model to that list — it cannot invent
        │                             a domain/tier that doesn't exist in the org's config.
        ▼
NormalisedDirectoryRow[]             one row per sheet row: matched (high confidence),
        │                             unmatched (flagged, needsReview), or ambiguous
        ▼
reconcile.ts                         upserts contacts + directory_profiles, then
        │                             reconciles role_grants (source: "directory_sync" only)
        ▼
scripts/sync-directory.ts            dry-run by default; prints the diff; --apply to write
```

## Case analysis, best to worst

### 1. Clean row, confident match
Phone parses, domain/role text matches an existing slug unambiguously. Upsert `contacts` +
`directory_profiles`; if the matched tier differs from any existing `directory_sync`-sourced
grant, update it; if none exists, create one.

### 2. Domain or role text doesn't match anything configured
**Never guess.** The row is written to `directory_profiles` with `domainId`/`roleTierId` left
null, `needsReview: true`, `reviewReason` naming what didn't match. No `role_grants` row is
created or touched for it. The sync's printed summary surfaces every flagged row by name — this is
what "flag for review" means operationally, not a silent skip.

### 3. Phone number doesn't parse
`libphonenumber-js`'s non-throwing parse returns `undefined` for garbage input (verified: never
throws). The row is flagged (`reviewReason: "unparseable phone number"`) and **skipped entirely**
for contact/grant purposes — there is no JID to upsert against. It still gets recorded in the raw
sync log so it's visible, not silently dropped.

### 4. Same phone number appears twice in the sheet
This is not "the LLM's job to resolve." Detected deterministically, before normalization even
runs: if two raw rows produce the same E.164 number, both are flagged as a **conflict**, neither
is applied, and the summary names both row numbers. Silently picking the last-seen row would mean
a stale duplicate could overwrite a correct one with no visibility.

### 5. A domain/role match is plausible but not confident
The structured-output schema includes a confidence signal per row. Low-confidence matches are
treated the same as unmatched (case 2) — flagged, not applied. A wrong high-confidence-looking
auto-grant is worse than one extra row a human has to glance at.

### 6. Someone is removed from the sheet entirely
Their `directory_profiles` row is **not deleted** — it's marked stale (a `lastSyncedAt` that
stops advancing is the signal, not a boolean flag needing its own migration). Any `role_grants`
row with `source: "directory_sync"` tied to them is **revoked** (tombstoned — `revokedAt` set,
never a hard delete, same pattern as `memories.forgottenReason`). A `role_grants` row with
`source: "manual"` for the same person is **never touched**, regardless of what the sheet says —
this is the entire point of the `source` column (ADR 0009).

**Deliberate consequence worth flagging explicitly:** `directory_profiles.domainId`/`roleTierId`
are *not* cleared when the corresponding grant is revoked — only the grant is tombstoned. A
profile can therefore still read "Domain Lead" for someone whose grant was revoked yesterday.
`directory_profiles` is descriptive metadata for Anya to talk about a person (bio, socials, "what
they told the sheet their role is") — it is **never** the source a capability check reads.
Every permission decision goes through `resolveCapabilities` against `role_grants`
(`identity/capabilities.ts`), which already only counts non-revoked rows. Do not add a shortcut
that reads `directory_profiles.roleTierId` to decide what someone can do.

### 7. Someone's role changes in the sheet (promotion/demotion via spreadsheet edit)
Handled as: the old `directory_sync`-sourced grant for that domain is revoked, a new one is
created for the new tier. Not an in-place update of the tier column on the existing grant row —
revoking-and-recreating preserves the history of who held what, when, which an in-place update
would silently erase.

### 8. The sheet isn't shared with the service account
Google returns `403 PERMISSION_DENIED` (verified against the standard Google API error model).
The script fails loudly before touching the database at all — no partial state, no rows processed.
Points the operator at `agents/workflows/google-sheets-setup.md`.

### 9. Wrong spreadsheet ID or wrong tab/range name
`404 NOT_FOUND` (bad spreadsheet ID) or `400` with `"Unable to parse range"` (bad tab name) —
both verified against Google's documented error shapes. Mapped onto the shared `VendorError`
taxonomy (`not_found` / `schema_mismatch` respectively) so the failure is legible, not a raw HTTP
error dump.

### 10. Service account key expired, revoked, or malformed
Fails at the token-exchange step, before any Sheets API call — `invalid_grant` from Google's OAuth
token endpoint. Mapped to `unauthorized`, not retried (retrying a bad credential wastes calls and
teaches nothing).

### 11. Claude's structured-output call fails or is rate-limited
The whole sheet is normalized in **one batched call**, not one call per row — a single failure
means the whole run fails cleanly (nothing partially normalized to reconcile against), and a retry
re-sends the same request. `stop_reason` is checked before trusting `parsed_output`:
`"max_tokens"` means a possibly-truncated result and must not be used as if complete;
`"refusal"` must not be indexed into blindly.

### 12. The organization has zero domains or role tiers configured yet
(`pnpm seed:org` hasn't run.) The sync still runs — phone/name/bio/socials get normalized and
`directory_profiles` still populates — but every row's domain/role match is necessarily empty,
since there's nothing to match against. No grants are created. This is a normal, not an error,
state for a fresh deployment doing the sheet import before the org profile.

### 13. Two people share a name but have different phone numbers
Never an issue **if matching is always done on phone number, never on name** — this is stated as
a hard rule, not a heuristic, precisely because name collisions are common and phone numbers are
the one field the sheet and WhatsApp already agree is the identity key.

### 14. The sync is re-run with no changes in the sheet
Fully idempotent: the diff shows zero creates/updates/revokes, `--apply` (or dry-run) writes
nothing new. This is what makes "re-run it whenever you want" safe rather than something to be
careful about — re-running is the intended way to pick up any sheet edit, not a special operation.

## What must exist in the schema before any of this works

- `role_grants.source` (`"manual" | "directory_sync"`) — the single mechanism that keeps a
  sheet-driven sync from ever touching a hand-created grant.
- `directory_profiles.rawSourceData` (jsonb) — the raw sheet row, archived, so a normalization bug
  found later can be diagnosed and reprocessed without needing the sheet's history to still exist.
- `directory_profiles.needsReview` + `reviewReason` — every "don't guess" case above needs
  somewhere to land that's visible, not a silent no-op.
- Phone-based dedup happens in code (case 4), not a DB constraint — the same conflict must be
  caught before either candidate row reaches an insert, not after.

## Test checklist

The cases most worth a test each, because they're the ones that would otherwise fail silently:
**2** (unmatched domain flagged, not guessed), **4** (duplicate phone conflict caught before
insert), **6** (revoke only `directory_sync`-sourced grants, never `manual`), **7** (revoke +
recreate on role change, not in-place update), **14** (idempotent re-run).
