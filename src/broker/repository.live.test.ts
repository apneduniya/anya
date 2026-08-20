/**
 * Proves the credential broker against a real Postgres with the real
 * `pgcrypto` extension — the encryption/decryption round trip, the wrong-key
 * failure mode, and rotation-not-overwrite are exactly the parts a fake
 * database could not honestly exercise.
 *
 * Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { brokerCredentials, contacts } from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import {
  BrokerCredentialConflictError,
  listCredentials,
  retrieveCredential,
  revokeCredential,
  storeCredential,
} from "./repository.js";

const config = loadConfig();
let handle: DbHandle;

const owner = toJid("919876500201@s.whatsapp.net");
const ENCRYPTION_KEY = `test-key-${randomUUID()}`;

function clockAt(date: Date) {
  return () => date;
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values({ jid: owner })
    .onConflictDoNothing({ target: contacts.jid });
});

afterAll(async () => {
  await handle.db
    .delete(brokerCredentials)
    .where(eq(brokerCredentials.scope, `private:${owner}`));
  await handle.db.delete(contacts).where(eq(contacts.jid, owner));
  await handle.close();
});

describe("credential broker (live)", () => {
  it("round-trips a real secret through pgcrypto encryption", async () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    const secret = `sk-real-secret-${randomUUID()}`;

    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "test-account-1",
      secretValue: secret,
      createdByJid: owner,
    });

    const retrieved = await retrieveCredential(
      handle.db,
      ENCRYPTION_KEY,
      scope,
      "test-account-1",
    );
    expect(retrieved).toBe(secret);
  });

  it("the stored ciphertext is not the plaintext, verified by reading the raw row", async () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    const secret = "a-plaintext-value-that-must-not-appear-in-storage";

    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "test-account-2",
      secretValue: secret,
      createdByJid: owner,
    });

    const [row] = await handle.db
      .select({ encryptedSecret: brokerCredentials.encryptedSecret })
      .from(brokerCredentials)
      .where(eq(brokerCredentials.accountName, "test-account-2"));
    expect(row?.encryptedSecret).toBeDefined();
    expect(row?.encryptedSecret).not.toContain(secret);
  });

  it("the wrong encryption key cannot decrypt a real secret", async () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "test-account-3",
      secretValue: "correct-horse-battery-staple",
      createdByJid: owner,
    });

    await expect(
      retrieveCredential(
        handle.db,
        "a-completely-wrong-key",
        scope,
        "test-account-3",
      ),
    ).rejects.toThrow();
  });

  it("storing a credential with the same name rotates it, not overwrites in place", async () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "test-account-4",
      secretValue: "old-value",
      createdByJid: owner,
    });
    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "test-account-4",
      secretValue: "new-value",
      createdByJid: owner,
    });

    const retrieved = await retrieveCredential(
      handle.db,
      ENCRYPTION_KEY,
      scope,
      "test-account-4",
    );
    expect(retrieved).toBe("new-value");

    // Both rows still exist — rotation is a tombstone, not a delete.
    const rows = await handle.db
      .select()
      .from(brokerCredentials)
      .where(eq(brokerCredentials.accountName, "test-account-4"));
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
  });

  it("revoking a credential makes it unretrievable, and reports whether anything was revoked", async () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "test-account-5",
      secretValue: "will-be-revoked",
      createdByJid: owner,
    });

    const revoked = await revokeCredential(
      handle.db,
      clockAt(new Date()),
      scope,
      "test-account-5",
    );
    expect(revoked).toBe(true);

    const afterRevoke = await retrieveCredential(
      handle.db,
      ENCRYPTION_KEY,
      scope,
      "test-account-5",
    );
    expect(afterRevoke).toBeNull();

    const revokedAgain = await revokeCredential(
      handle.db,
      clockAt(new Date()),
      scope,
      "test-account-5",
    );
    expect(revokedAgain).toBe(false);
  });

  it("retrieving a credential that never existed returns null, not an error", async () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    const result = await retrieveCredential(
      handle.db,
      ENCRYPTION_KEY,
      scope,
      "never-existed",
    );
    expect(result).toBeNull();
  });

  it("listCredentials reports names and metadata, never the secret value", async () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "test-account-6",
      secretValue: "should-never-appear-in-a-listing",
      createdByJid: owner,
    });

    const list = await listCredentials(handle.db, scope);
    const entry = list.find((c) => c.accountName === "test-account-6");
    expect(entry).toBeDefined();
    expect(entry?.createdByJid).toBe(owner);
    expect(JSON.stringify(list)).not.toContain(
      "should-never-appear-in-a-listing",
    );
  });

  it("two different scopes' credentials under the same account name don't collide", async () => {
    const scopeA = { kind: "private" as const, ownerJid: owner };
    const otherOwner = toJid("919876500202@s.whatsapp.net");
    await handle.db
      .insert(contacts)
      .values({ jid: otherOwner })
      .onConflictDoNothing({ target: contacts.jid });
    const scopeB = { kind: "private" as const, ownerJid: otherOwner };

    try {
      await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
        scope: scopeA,
        accountName: "shared-name",
        secretValue: "value-for-a",
        createdByJid: owner,
      });
      await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
        scope: scopeB,
        accountName: "shared-name",
        secretValue: "value-for-b",
        createdByJid: otherOwner,
      });

      expect(
        await retrieveCredential(
          handle.db,
          ENCRYPTION_KEY,
          scopeA,
          "shared-name",
        ),
      ).toBe("value-for-a");
      expect(
        await retrieveCredential(
          handle.db,
          ENCRYPTION_KEY,
          scopeB,
          "shared-name",
        ),
      ).toBe("value-for-b");
    } finally {
      await handle.db
        .delete(brokerCredentials)
        .where(eq(brokerCredentials.scope, `private:${otherOwner}`));
      await handle.db.delete(contacts).where(eq(contacts.jid, otherOwner));
    }
  });

  it("throws a clear ConfigError when no encryption key is configured", async () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    await expect(
      storeCredential(handle.db, clockAt(new Date()), "", {
        scope,
        accountName: "no-key-test",
        secretValue: "irrelevant",
        createdByJid: owner,
      }),
    ).rejects.toThrow(/BROKER_ENCRYPTION_KEY/);
    await expect(
      retrieveCredential(handle.db, "", scope, "no-key-test"),
    ).rejects.toThrow(/BROKER_ENCRYPTION_KEY/);
  });

  /**
   * Opens a transaction on `client` that revokes any active row for
   * `(scopeKey, accountName)`, inserts a new active one, then blocks —
   * uncommitted — until the returned `release()` is called. Returns once
   * the insert has actually been *issued* (not committed), so a caller can
   * reliably start a second, colliding attempt only after this one is
   * genuinely mid-flight, rather than guessing at timing (a first version
   * of this test started both sides "simultaneously" via `Promise
   * .allSettled` with no ordering between them, and both silently
   * fulfilled — the second side's own untouched sequence raced all the way
   * to a clean commit before the first side's insert even reached the
   * server, so no real collision ever happened; explicit hold-open-until-
   * issued sequencing is what makes it deterministic instead).
   */
  function beginHeldTransaction(
    client: postgres.Sql,
    scopeKey: string,
    accountName: string,
    secretMarker: string,
  ): {
    readonly insertIssued: Promise<void>;
    readonly transaction: Promise<unknown>;
    release(): void;
  } {
    let release: () => void = () => {};
    const releaseSignal = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resolveInsertIssued: () => void = () => {};
    const insertIssued = new Promise<void>((resolve) => {
      resolveInsertIssued = resolve;
    });
    const transaction = client.begin(async (tx) => {
      await tx`update broker_credentials set revoked_at = now()
               where scope = ${scopeKey} and account_name = ${accountName} and revoked_at is null`;
      await tx`insert into broker_credentials (scope, account_name, encrypted_secret, created_by_jid)
               values (${scopeKey}, ${accountName}, ${secretMarker}, ${owner})`;
      resolveInsertIssued();
      await releaseSignal; // Held open, uncommitted, until the caller releases it.
    });
    return { insertIssued, transaction, release };
  }

  it("storeCredential itself surfaces BrokerCredentialConflictError, not a raw PostgresError, when it collides with an uncommitted concurrent insert", async () => {
    // Same deterministic collision as above, but the losing side calls
    // through `storeCredential` itself — proves `isActiveCredentialConflict`'s
    // real error-shape check (verified empirically against the real
    // `postgres` driver, not guessed) and the catch/rethrow in
    // `storeCredential` actually fire end to end, not just that the DB
    // constraint exists.
    const scope = { kind: "private" as const, ownerJid: owner };
    const scopeKey = `private:${owner}`;
    const accountName = `race-test-b-${randomUUID()}`;

    const clientA = postgres(config.databaseUrl, {
      max: 1,
      onnotice: () => {},
    });
    try {
      const a = beginHeldTransaction(
        clientA,
        scopeKey,
        accountName,
        "irrelevant-a",
      );
      // storeCredential only starts once A's insert is genuinely issued
      // (uncommitted) — the same ordering guarantee as the test above,
      // ensuring storeCredential's own insert is the one forced to block
      // and then lose, not whichever side happens to race ahead.
      await a.insertIssued;
      const bAttempt = storeCredential(
        handle.db,
        clockAt(new Date()),
        ENCRYPTION_KEY,
        {
          scope,
          accountName,
          secretValue: "value-from-storeCredential",
          createdByJid: owner,
        },
      );

      // Same reasoning as the previous test's delay: `storeCredential`'s
      // own insert is expected to block on A's uncommitted row, so there's
      // no signal to await other than giving it real time to reach that
      // blocked state before A is released.
      await new Promise((resolve) => setTimeout(resolve, 300));

      a.release();
      await a.transaction;

      await expect(bAttempt).rejects.toBeInstanceOf(
        BrokerCredentialConflictError,
      );
    } finally {
      await clientA.end({ timeout: 5 });
    }
  });
});
