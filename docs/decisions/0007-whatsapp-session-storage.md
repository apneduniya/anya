# 0007. File-based WhatsApp session storage

- **Status:** accepted
- **Date:** 2026-08-11

## Context

`zaileys` needs somewhere to persist the WhatsApp session (encrypted signal keys plus
authentication credentials) so the process can reconnect without re-pairing on every restart.
Verified directly from zaileys' source (`auth/adapters/`), two options exist behind the same
`AuthStoreBundle` interface:

- **File-based** (`FileAuthStore`) — the library's own default, writing atomically to
  `<basePath>/creds.json` plus per-key signal files. Zero extra dependency.
- **Postgres-backed** (`PostgresAuthStore`) — takes a `PgPoolLike` (node-postgres/`pg`-shaped pool
  or connection string), a **different client than this project's own** `postgres` package used by
  Drizzle. Adopting it means a new dependency, not reuse of an existing connection.

ADR 0004 already settled the relevant framing: the WhatsApp auth session is explicitly named as
*the one piece of local state* a disposable VM is allowed to hold — "the only local state is the
WhatsApp auth session — which can be re-paired." So the file store is not in tension with ADR
0004; it is what ADR 0004 already assumed.

The real trade is a people/process fact, not a technical one: **how expensive is a re-pair, given
who holds the dedicated SIM relative to who manages the VM?** If a VM migration and a re-pair can
both be done by the same person in one sitting, the file store's cost is a few minutes. If the SIM
handset and the infrastructure access are split across two volunteers, a migration becomes a
scheduling problem between them.

## Decision

**File-based storage** (`FileAuthStore`, `basePath: config.whatsapp.sessionDir`), for now.

This is deliberately the simpler default for getting the smoke-test phase working, not a
permanent architectural commitment. The port (`AuthStoreConfig` in `src/transport/types.ts`) is
a closed union specifically so this choice is reversible in one file:

```ts
export type AuthStoreConfig = { kind: "file"; dir: string };
// a `{ kind: "postgres"; ... }` variant is the named revisit path below,
// added behind this same union
```

Only `src/transport/zaileys/client.ts`'s `toAuthStoreBundle` function would need to change if the
decision flips — the port, every caller, and every other file in `transport/` stay untouched.

## Consequences

**Easier:** no new dependency, uses zaileys' own most-tested code path (the file adapter is its
default), and the session directory is trivially inspectable/backupable by hand if ever needed.

**Harder / accepted:** losing the VM (ADR 0004's whole premise) means a full re-pair, which needs
physical or remote access to the dedicated SIM handset — see
`agents/workflows/whatsapp-pairing.md`. This is accepted, not mitigated, for now.

**Revisit trigger:** if the dedicated-SIM handset and whoever performs VM migrations are reliably
different people (or in different time zones, or otherwise not reachable in the same window),
switch to the Postgres-backed variant so a migration becomes "point a fresh box at the same
`DATABASE_URL`" with zero manual re-pair step. Budget for the `pg`-shaped pool dependency this
adds, distinct from the `postgres` package already used elsewhere, and for namespacing the
storage key per session — a shared-storage adapter used by two `Client` instances without
namespacing silently clobbers credentials, a documented risk distinct from the socket-level
`connection-replaced` kick (see ADR 0002 and `agents/architecture/lifecycle-and-guardrails.md`).

## Alternatives considered

**Postgres-backed (`PostgresAuthStore`).** The better answer if the people/process fact above
turns out to be a real problem — session state would live in Neon alongside everything else, and
a VM migration would need no manual step at all. Not chosen now because it is less battle-tested
than zaileys' own file adapter and introduces a dependency this phase doesn't otherwise need. This
is the standing revisit path, not a rejected idea.
