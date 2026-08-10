# Google Sheets Directory Setup

Operational runbook for `src/directory/` and `scripts/sync-directory.ts` (ADR 0009,
`agents/architecture/directory-sync.md`). Read this before running `pnpm sync:directory` for the
first time.

## What this is for

The sheet is the source of truth for **people identity** — phone number, name, domain, role,
socials, bio — not for anything Anya learns from conversation (that stays in `memories`, untouched
by this pipeline). `pnpm sync:directory` reads the sheet, matches free-text domain/role columns
onto this organization's actual configured domains and tiers, and reconciles the result into
`contacts`, `directory_profiles`, and `role_grants`. It is dry-run by default: it never writes
without `--apply`.

## 1. Enable the Sheets API

In [Google Cloud Console](https://console.cloud.google.com/), on the project you want to use:
**APIs & Services → Enable APIs and Services → search "Google Sheets API" → Enable.**

## 2. Create a service account

1. **APIs & Services → Credentials → Create Credentials → Service account.**
2. Give it a descriptive name (e.g. `anya-directory-sync`). No project-level role is needed —
   access is granted per-sheet in step 4, not via IAM.
3. Once created, open the service account → **Keys → Add Key → Create new key → JSON**. This
   downloads a `.json` file — **treat it exactly like a password.** Never commit it, never paste
   its contents anywhere, never put it in Slack/WhatsApp. Store it on the deployment VM only.

## 3. Set the key path

Move the downloaded file somewhere outside the git working tree (e.g. `~/.config/anya/directory-service-account.json`),
then in `.env`:

```
DIRECTORY_SERVICE_ACCOUNT_KEY_PATH=/absolute/path/to/directory-service-account.json
```

`loadServiceAccountKey` (`src/directory/google-sheets/client.ts`) gives a specific error if this
path is wrong, unreadable, or not valid JSON — the failure won't look like a generic auth error.

## 4. Share the sheet with the service account

Open the downloaded JSON key file and copy the `client_email` value (looks like
`anya-directory-sync@your-project.iam.gserviceaccount.com`). In the Google Sheet itself: **Share →
add that email address → Viewer.** Viewer is enough and is what this pipeline requests
(`SHEETS_READONLY_SCOPE` in `client.ts`) — write-back is deliberately out of scope until the
chat-driven promote/demote command exists (ADR 0009).

Without this step, `pnpm sync:directory` fails at the fetch step with a clear `unauthorized`
`VendorError` naming the sheet.

## 5. Set the remaining env vars

```
DIRECTORY_SHEET_ID=              # the long id in the sheet's URL between /d/ and /edit
DIRECTORY_SHEET_NAME=Sheet1      # the tab name, not the file name
DIRECTORY_DEFAULT_COUNTRY=IN     # used only when a phone number has no country code
```

Then the column-header mappings — these must match your sheet's actual header row exactly (case
and spelling), not the other way around:

```
DIRECTORY_COLUMN_PHONE=Phone
DIRECTORY_COLUMN_NAME=Name
DIRECTORY_COLUMN_DOMAIN=Domain
DIRECTORY_COLUMN_ROLE=Role
DIRECTORY_COLUMN_BIO=Details
DIRECTORY_COLUMN_INSTAGRAM=Instagram
DIRECTORY_COLUMN_LINKEDIN=LinkedIn
DIRECTORY_COLUMN_TWITTER=Twitter
DIRECTORY_COLUMN_GITHUB=GitHub
DIRECTORY_COLUMN_PORTFOLIO=Portfolio
```

A sheet without one of the social columns is fine — leave the default header name; a genuinely
missing column just means every row's value for that platform comes back blank (`row.ts`'s
`cleanSocial`), never an error.

## 6. Seed the organization first

The sync matches domain/role text against **this organization's actual domains and role tiers** —
if none are seeded yet, every non-blank domain/role cell gets flagged, not matched (case 12,
`directory-sync.md`). Run `pnpm seed:org src/identity/organizations/<your-profile>.ts` first if you
haven't already (see the main README).

## 7. Run it — dry run first, always

```
pnpm sync:directory
```

This prints a summary (creates / revokes / flagged rows) and writes nothing. Read the flagged-row
list before ever passing `--apply` — a flagged row means the sheet's domain or role text didn't
match anything configured, not that it was silently guessed. Common causes: a typo in the sheet, a
domain/tier that hasn't been seeded yet, or an ambiguous description the model wasn't confident
about.

Once the dry run looks right:

```
pnpm sync:directory --apply
```

If the sheet ever produces **zero usable rows** while sync-sourced grants already exist —
cleared by accident, the header row renamed, wrong tab configured — `--apply` refuses to run and
explains why, rather than silently revoking every grant it's ever created. Fix the underlying
problem, or pass `--allow-empty` only if the sheet is genuinely meant to be empty right now (e.g. a
brand-new org with no leads seeded yet).

## Re-running

Every run is safe to repeat. It's level-triggered: it diffs the sheet's current state against
what it created last time and converges, so running it again after fixing a flagged row, adding a
new lead, or changing someone's role is the normal workflow — not a special "re-sync" mode.

## What this will never touch

- **Manual grants.** `role_grants.source` tags every row this pipeline creates as
  `directory_sync`. A grant given by a top lead directly in chat (once that feature exists,
  deferred to `agent/`) is tagged `manual` and this sync can never see it, let alone revoke it
  (`src/directory/reconcile.ts`'s `loadExistingSyncGrants`).
- **Anything in `memories`.** This is a separate, structured, externally-maintained identity
  layer, not the provenance-tracked facts Anya learns from conversation.
- **The sheet itself.** Read-only scope, always. If write-back (sheet updates from a chat
  promote/demote) is ever built, it needs its own explicit scope and its own ADR update.

## Moving off Google Sheets later

`DirectorySource` (`src/directory/types.ts`) is a port — `createGoogleSheetsDirectorySource` is one
adapter behind it. Switching to Notion (or anything else) later means writing a
`src/directory/notion/` adapter with the same `fetchRows()` shape and changing the one
`SOURCE_SYSTEM`/adapter-selection line in `scripts/sync-directory.ts` — nothing else in the
pipeline (`row.ts`, `llm/`, `matched-row.ts`, `plan.ts`, `reconcile.ts`) needs to change.
