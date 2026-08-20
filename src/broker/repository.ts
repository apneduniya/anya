/**
 * The credential broker (plan 0005 Phase 3) — a named account's secret,
 * scoped and encrypted at rest, injected at the moment of use. Decided
 * 2026-08-14: a self-hosted `pgcrypto`-encrypted table, not AWS Secrets
 * Manager or a dedicated secrets-broker product — see
 * `docs/plans/0005-primitives-scheduler-and-cloud.md` Phase 3 for the full
 * reasoning and the accepted tradeoff.
 *
 * **This module is the only code that ever sees a decrypted secret.** The
 * encryption key lives in application config (`config.broker.encryptionKey`,
 * `BROKER_ENCRYPTION_KEY`), passed in by every caller — never read from
 * `process.env` here directly (AGENTS.md: `config/` is the only reader of
 * it) and never stored in the database alongside the ciphertext it unlocks.
 *
 * **Not yet consumed by anything** — this is the storage layer only, built
 * ahead of Phase 4 (shell/exec) on purpose, the same "pure module before its
 * tool-server layer" order `workspace/` already established. Phase 4's own
 * exec primitive is what will actually call `retrieveCredential` right
 * before spawning a command and inject the value as an ephemeral env var
 * scoped to that one invocation (plan 0001 S22/S24, plan 0002 P17) — never
 * a persistent shell env, never written to a path the sandbox can read back.
 * There is deliberately no chat-facing tool here yet: what a human-facing
 * "store a credential" tool should look like depends on how Phase 4 actually
 * wants to name/select an account, which isn't decided yet either.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { brokerCredentials } from "../db/schema.js";
import { ConfigError } from "../lib/errors.js";
import type { Clock } from "../lib/time.js";
import { serializeScope, type ResourceScope } from "../scope/types.js";
import type { Jid } from "../transport/types.js";

function requireKey(encryptionKey: string): string {
  if (encryptionKey.length === 0) {
    throw new ConfigError(
      "BROKER_ENCRYPTION_KEY is not set — the credential broker cannot store or retrieve secrets without it.",
    );
  }
  return encryptionKey;
}

/**
 * Two callers racing to store the *first* credential for a given
 * `(scope, accountName)` — no existing active row for either to revoke, so
 * `storeCredential`'s own revoke-then-insert has nothing to serialize the
 * pair on — could previously both insert, leaving two simultaneously-active
 * rows (found in review 2026-08-15). `broker_credentials_active_unique_idx`
 * (`db/schema.ts`, migration `drizzle/0026_great_warbound.sql`) now makes
 * the loser's insert fail at the database instead; this is what
 * `storeCredential` throws when that happens, rather than letting a raw
 * `PostgresError` leak through — same "domain error colocated with its own
 * module, extends `Error` directly" convention `workspace/store.ts`'s
 * `WorkspacePathViolationError` already uses, not `lib/errors.ts`'s
 * cross-cutting `VendorError`/`ConfigError` taxonomy (this isn't an
 * external vendor failure or a config problem).
 */
export class BrokerCredentialConflictError extends Error {
  constructor(
    readonly scope: string,
    readonly accountName: string,
  ) {
    super(
      `a credential named "${accountName}" for scope "${scope}" was stored concurrently by another caller`,
    );
    this.name = "BrokerCredentialConflictError";
  }
}

const ACTIVE_UNIQUE_CONSTRAINT_NAME = "broker_credentials_active_unique_idx";
const POSTGRES_UNIQUE_VIOLATION_CODE = "23505";

/** `true` only for the exact constraint this module's own race-guard adds —
 * checked by constraint name, not the error code alone (verified
 * empirically against the real `postgres` driver: `code` is a bare numeric
 * SQLSTATE shared by *every* unique violation in this database, so code
 * alone would misattribute an unrelated conflict on the same statement to
 * this specific race). Checked against a plain `{code, constraint_name}`-
 * shaped object — see `isActiveCredentialConflict`'s own comment on why the
 * *actual* error `storeCredential` sees is one level removed from this
 * shape. */
function hasConflictShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { code?: unknown; constraint_name?: unknown };
  return (
    String(candidate.code) === POSTGRES_UNIQUE_VIOLATION_CODE &&
    candidate.constraint_name === ACTIVE_UNIQUE_CONSTRAINT_NAME
  );
}

/**
 * `err.code`/`err.constraint_name` live on the raw `postgres` driver's own
 * `PostgresError` — verified empirically against a real constraint
 * violation. But `storeCredential` goes through Drizzle
 * (`drizzle-orm/postgres-js`), which wraps that raw error one level deeper:
 * live-tested and confirmed the object `db.transaction` actually rejects
 * with carries `code`/`constraint_name` on **`err.cause`**, not on `err`
 * itself (`err`'s own keys are `query`/`params`/`cause`) — a real, distinct
 * finding from the bare-driver check, not an assumption carried over from
 * it. Checked at both levels rather than only the wrapped one, so this
 * keeps working if a caller ever reaches this DB directly through the raw
 * driver instead of through Drizzle.
 */
function isActiveCredentialConflict(err: unknown): boolean {
  if (hasConflictShape(err)) return true;
  if (typeof err !== "object" || err === null) return false;
  return hasConflictShape((err as { cause?: unknown }).cause);
}

export interface StoreCredentialInput {
  readonly scope: ResourceScope;
  readonly accountName: string;
  readonly secretValue: string;
  readonly createdByJid: Jid;
  /** Plan 0005 Phase 4 — which hostnames this credential's sandboxed-shell
   * masking may inject the real value into. `undefined`/empty means never
   * shell-eligible — see the column's own doc comment in `db/schema.ts`. */
  readonly allowedHosts?: readonly string[];
}

/**
 * Stores a new secret under `(scope, accountName)`, encrypted with
 * `pgp_sym_encrypt` under the configured key. **Rotation, not overwrite**:
 * any existing active credential with the same name is revoked first (in
 * the same transaction), then a fresh row is inserted — so a credential's
 * own history survives being rotated, the same tombstone posture
 * `scope_grants`/`pipedream_connections` already use.
 */
export async function storeCredential(
  db: Db,
  clock: Clock,
  encryptionKey: string,
  input: StoreCredentialInput,
): Promise<{ readonly id: string }> {
  const key = requireKey(encryptionKey);
  const scopeKey = serializeScope(input.scope);

  try {
    return await db.transaction(async (tx) => {
      await tx
        .update(brokerCredentials)
        .set({ revokedAt: clock() })
        .where(
          and(
            eq(brokerCredentials.scope, scopeKey),
            eq(brokerCredentials.accountName, input.accountName),
            isNull(brokerCredentials.revokedAt),
          ),
        );

      const [row] = await tx
        .insert(brokerCredentials)
        .values({
          scope: scopeKey,
          accountName: input.accountName,
          encryptedSecret: sql`encode(pgp_sym_encrypt(${input.secretValue}, ${key}), 'base64')`,
          createdByJid: input.createdByJid,
          allowedHosts: input.allowedHosts ?? null,
        })
        .returning({ id: brokerCredentials.id });
      if (!row) throw new Error("storeCredential: insert returned no row");
      return { id: row.id };
    });
  } catch (err: unknown) {
    if (isActiveCredentialConflict(err)) {
      throw new BrokerCredentialConflictError(scopeKey, input.accountName);
    }
    throw err;
  }
}

/**
 * Decrypts and returns the active secret for `(scope, accountName)`, or
 * `null` if none exists (never stored, or revoked) — a missing credential
 * is an ordinary, expected state, matching every other "not found" in this
 * codebase, not an error.
 */
export async function retrieveCredential(
  db: Db,
  encryptionKey: string,
  scope: ResourceScope,
  accountName: string,
): Promise<string | null> {
  const key = requireKey(encryptionKey);
  const scopeKey = serializeScope(scope);

  const rows = await db
    .select({
      secret: sql<string>`pgp_sym_decrypt(decode(${brokerCredentials.encryptedSecret}, 'base64'), ${key})`,
    })
    .from(brokerCredentials)
    .where(
      and(
        eq(brokerCredentials.scope, scopeKey),
        eq(brokerCredentials.accountName, accountName),
        isNull(brokerCredentials.revokedAt),
      ),
    )
    .limit(1);
  return rows[0]?.secret ?? null;
}

export interface CredentialSummary {
  readonly accountName: string;
  readonly createdAt: Date;
  readonly createdByJid: Jid;
}

/**
 * Every active credential's own name and metadata for a scope — **never
 * the secret value itself**, so this is safe to expose in a future "list my
 * connected accounts"-style read without needing the encryption key at all.
 */
export async function listCredentials(
  db: Db,
  scope: ResourceScope,
): Promise<readonly CredentialSummary[]> {
  const scopeKey = serializeScope(scope);
  const rows = await db
    .select({
      accountName: brokerCredentials.accountName,
      createdAt: brokerCredentials.createdAt,
      createdByJid: brokerCredentials.createdByJid,
    })
    .from(brokerCredentials)
    .where(
      and(
        eq(brokerCredentials.scope, scopeKey),
        isNull(brokerCredentials.revokedAt),
      ),
    );
  return rows.map((r) => ({ ...r, createdByJid: r.createdByJid as Jid }));
}

export interface ShellEligibleCredential {
  readonly accountName: string;
  readonly allowedHosts: readonly string[];
}

/**
 * Every active credential for a scope that carries a non-empty
 * `allowedHosts` — plan 0005 Phase 4's own input for building a session's
 * sandbox mask config (`agent/exec-sandbox.ts`). Deliberately still never
 * touches the encryption key or decrypts anything: this only tells the
 * caller *which named credentials exist to mask*, not their values — the
 * same "list metadata only" posture `listCredentials` already has, just
 * filtered to the subset actually eligible for shell injection.
 */
export async function listShellEligibleCredentials(
  db: Db,
  scope: ResourceScope,
): Promise<readonly ShellEligibleCredential[]> {
  const scopeKey = serializeScope(scope);
  const rows = await db
    .select({
      accountName: brokerCredentials.accountName,
      allowedHosts: brokerCredentials.allowedHosts,
    })
    .from(brokerCredentials)
    .where(
      and(
        eq(brokerCredentials.scope, scopeKey),
        isNull(brokerCredentials.revokedAt),
      ),
    );
  const eligible: ShellEligibleCredential[] = [];
  for (const r of rows) {
    if (r.allowedHosts && r.allowedHosts.length > 0) {
      eligible.push({
        accountName: r.accountName,
        allowedHosts: r.allowedHosts,
      });
    }
  }
  return eligible;
}

/** `true` if an active credential existed and was just revoked; `false` if
 * there was nothing active to revoke — same "tell the caller what actually
 * happened" posture `revokeConnection`/`revokeGrantsForResource` already
 * take, never a silent no-op reported as success. */
export async function revokeCredential(
  db: Db,
  clock: Clock,
  scope: ResourceScope,
  accountName: string,
): Promise<boolean> {
  const scopeKey = serializeScope(scope);
  const result = await db
    .update(brokerCredentials)
    .set({ revokedAt: clock() })
    .where(
      and(
        eq(brokerCredentials.scope, scopeKey),
        eq(brokerCredentials.accountName, accountName),
        isNull(brokerCredentials.revokedAt),
      ),
    )
    .returning({ id: brokerCredentials.id });
  return result.length > 0;
}
