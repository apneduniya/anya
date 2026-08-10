# TypeScript and Code Quality

Matches the sibling `rocky` repo so the team moves between them without friction.

## Toolchain

TypeScript, ESM (`"type": "module"`), Node >= 24, `pnpm`. Build with `tsup`, test with `vitest`,
lint and format with `oxlint` + `oxfmt`.

**Never hand-format.** `pnpm format` is authoritative; the committed style is whatever oxfmt
produces. `.oxfmtrc.json` carries only options this oxfmt version actually honours — `singleQuote`
is not among them yet, so the codebase uses double quotes. Do not add config keys the tool ignores;
a config that lies is worse than no config.

## Types

- **`strict: true`, and no `any`.** Where a type is genuinely unknown — a vendor response before
  parsing — use `unknown` and narrow with zod. `any` disables the tool that prevents the class of
  bug this project is most exposed to.
- **Parse at every boundary.** Env, MCP tool arguments, vendor responses, Notion payloads, WhatsApp
  messages. `zod` schemas live with the adapter that owns the boundary
  ([`vendor-adapters.md`](vendor-adapters.md) rule 2).
- **No non-null assertions (`!`) in application code.** If a value can be absent, handle it. `!` is
  a comment that says "I think this is fine" in a language that could have proved it.
- **Domain types are branded where confusion is plausible.** `type Jid = string & { readonly __brand: 'Jid' }`.
  There are several string-shaped identifiers here — JIDs, Notion page IDs, event IDs, dedupe keys —
  and passing the wrong one compiles fine without brands.
- **Prefer discriminated unions over optional-field soup.** The error taxonomy, lifecycle states, and
  rule outcomes are all unions. They give exhaustiveness checking, which is a compiler-enforced
  test.

## Errors

- One domain error union per port; adapters map onto it. Callers never see an HTTP status.
- **No silent catches.** `catch {}` is banned. Either handle it, or log with context and rethrow.
- Errors carry structured context (`{ eventId, ruleId, vendor }`), not interpolated strings — the
  logger is structured, so let it stay queryable.

## Functions and modules

- **A function does one thing at one level of abstraction.** The reliable smell is needing "and" to
  describe it.
- **Dependencies are parameters, not imports.** A function that needs the clock, the DB, or a vendor
  takes them as arguments. This is what makes the reconciliation cases testable without a network or
  a fake system time.
- **No module reads `process.env`** except `config/`. One typed, validated config object, constructed
  once.
- **Side effects live at the edges.** `insights/`, `rules/`, and the FSM are pure given their inputs.
  Sending, writing, and fetching happen in `transport/`, `db/`, and the adapters.

## Naming

- Say what it is, not what it technically is: `pendingCheckpoints`, not `dataArray`.
- Booleans read as assertions: `hasFiredThisCheckpoint`, `isOrganiser`.
- Match the domain vocabulary already in the docs — `checkpoint`, `dedupeKey`, `scope`, `speak()`,
  `reconcile()`. Renaming concepts between docs and code costs more than it looks like it does.

## Comments

Comment the **why**, never the what. The valuable comments in this codebase will all be of one kind:
a non-obvious external constraint, with a pointer.

```ts
// X charges $0.20 for a post containing a URL vs $0.015 without (research §17),
// so links go in the bio, not the post body.
```

Do not restate the code. Do not leave commented-out code — that is what git is for.

## DRY, honestly

**DRY applies to knowledge, not to shape.** One fact, one place: the capability matrix, the error
taxonomy, WhatsApp formatting rules, the chapter timezone. A second copy will drift, and the drift
will be a bug.

But two things that merely *look* alike are not duplication. Extract only when the third real
occurrence appears **and** the three encode the same *decision* rather than the same syntax.
Duplication is cheaper than the wrong abstraction — and the wrong abstraction is the more likely
failure in a codebase with several similar-shaped vendor adapters
([`vendor-adapters.md`](vendor-adapters.md)).

## Tests

See [`../workflows/testing.md`](../workflows/testing.md). One rule worth stating here: if a bug
reaches the group, the fix ships with the test that would have caught it. The reconciliation cases
are numbered specifically so a test can name the case it covers.

## Pull request checklist

- [ ] `pnpm typecheck && pnpm lint && pnpm test` clean
- [ ] Boundaries parsed with zod; no new `any`
- [ ] No vendor type crossed a module boundary
- [ ] External facts cite a research section rather than restating a number
- [ ] New external fact → research doc updated with a source and a date
- [ ] Expensive-to-reverse choice → ADR in `docs/decisions/`
- [ ] Anything that can send to the group goes through `speak()`
