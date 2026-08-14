#!/usr/bin/env node
/**
 * Rotates `BROKER_ENCRYPTION_KEY` itself — a different operation from
 * `storeCredential`'s per-account rotation (`src/broker/repository.ts`),
 * which replaces one account's *secret value* and deliberately keeps the
 * old, now-revoked row for history. This script keeps every row's identity
 * and history exactly as-is and only re-encrypts `encrypted_secret` under a
 * new key — for when the *key itself* needs rotating (plan 0005 Phase 7,
 * edge case CD5), independent of whether any individual credential value
 * changed.
 *
 * **What this does and does not defend against**, stated plainly rather than
 * asserted: if the host itself is compromised (CB8/CD8 — "the account
 * administrator can read the instance's memory and disk"), an attacker who
 * already captured decrypted values in-memory gains nothing from this
 * script alone — the actual mitigation there is rotating each underlying
 * credential's *value* at its own source (Cloudflare, Pipedream, Anthropic,
 * WhatsApp re-pair — see agents/workflows/secret-rotation.md). This script
 * is for the narrower, real case where the *key* alone is suspected leaked
 * (a backup, a misconfigured log, a second unrelated bug) without the
 * decrypted values necessarily going with it.
 *
 * Every row is re-encrypted inside one transaction: decrypt under the old
 * key, immediately re-encrypt under the new one, verify the new ciphertext
 * decrypts back to the exact original plaintext before moving to the next
 * row — so a bad new key (typo, wrong value) fails loudly mid-transaction
 * and rolls back everything, never leaving some rows on the old key and
 * others on the new one. This now includes revoked/historical rows, not
 * only active ones — found in review 2026-08-15: an earlier version
 * filtered to `WHERE revoked_at IS NULL`, which directly contradicted this
 * script's own operator-facing "the old key now decrypts nothing" message,
 * since every revoked row stayed under the old key forever. `pgp_sym_encrypt`
 * produces different ciphertext bytes on every call for the same plaintext
 * (a random IV each time), and nothing in this schema depends on a revoked
 * row's specific ciphertext staying unchanged, so rotating them too is safe.
 *
 * The whole transaction also takes `LOCK TABLE ... IN EXCLUSIVE MODE` up
 * front (found missing in the same review): without it, a `storeCredential`
 * call on a different connection mid-rotation — using its own caller's
 * still-old-key config, since this script only touches the database, never
 * any other process's environment — could insert a row this transaction's
 * own `SELECT` never saw, silently escaping the rotation. `EXCLUSIVE`
 * blocks any concurrent `INSERT`/`UPDATE` against this table for the
 * rotation's (brief, rare, operator-triggered) duration while still
 * permitting `retrieveCredential`'s own plain reads to continue.
 *
 * Usage: `pnpm rotate:broker-key <new-key>`
 *   Reads the *old* key from `BROKER_ENCRYPTION_KEY` in the environment
 *   (via config, same as every other reader of it) — the new key is a CLI
 *   argument, never itself read from `.env`, so this script cannot be run
 *   by accident with old-key === new-key from a stale environment.
 */
import { sql } from "drizzle-orm";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import { brokerCredentials } from "../src/db/schema.js";
import { ConfigError } from "../src/lib/errors.js";

async function main(): Promise<void> {
  const newKey = process.argv[2];
  if (!newKey) {
    process.stderr.write("usage: pnpm rotate:broker-key <new-key>\n");
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  const oldKey = config.broker.encryptionKey;
  if (oldKey.length === 0) {
    throw new ConfigError(
      "BROKER_ENCRYPTION_KEY is not set — nothing to rotate from.",
    );
  }
  if (oldKey === newKey) {
    process.stderr.write(
      "rotate:broker-key: new key is identical to the current one — refusing a no-op rotation.\n",
    );
    process.exitCode = 1;
    return;
  }

  const { db, close } = connect(config.databaseUrl);
  try {
    const rowCount = await db.transaction(async (tx) => {
      // Found in review 2026-08-15: this blocked any concurrent
      // `storeCredential` call (insert/update against this table) for the
      // rotation's whole duration, without which a credential stored on a
      // different connection mid-rotation — under the *old* key, since its
      // caller's own config wasn't touched by this script — would never
      // be seen by the SELECT below, and would silently stay unrotatable
      // once the operator follows this script's own next-step advice and
      // discards the old key everywhere. `EXCLUSIVE`, not `ACCESS
      // EXCLUSIVE`: conflicts with the `ROW EXCLUSIVE` mode any
      // INSERT/UPDATE takes, but still permits a plain `SELECT` (
      // `retrieveCredential`'s own read path) to continue undisturbed
      // during the (brief, rare, operator-triggered) rotation window.
      await tx.execute(sql`LOCK TABLE broker_credentials IN EXCLUSIVE MODE`);

      // Every row, not only active ones — found in review 2026-08-15: a
      // `WHERE revoked_at IS NULL` filter here left every revoked/historical
      // row encrypted under the *old* key forever, directly contradicting
      // this script's own operator-facing claim below ("the old key now
      // decrypts nothing"). `pgp_sym_encrypt` produces different ciphertext
      // bytes on every call for the same plaintext (a random IV/session key
      // each time), and no column anywhere in this schema is tied to a
      // revoked row's specific ciphertext bytes staying unchanged — nothing
      // depends on a revoked row's encrypted value surviving a rotation
      // untouched, so rotating all of them is safe as well as necessary.
      const rows = await tx
        .select({
          id: brokerCredentials.id,
          encryptedSecret: brokerCredentials.encryptedSecret,
        })
        .from(brokerCredentials);

      for (const row of rows) {
        const [reencrypted] = await tx.execute<{
          plaintext: string;
          reencrypted: string;
          roundtrip: string;
        }>(sql`
          SELECT
            pgp_sym_decrypt(decode(${row.encryptedSecret}, 'base64'), ${oldKey}) AS plaintext,
            encode(pgp_sym_encrypt(
              pgp_sym_decrypt(decode(${row.encryptedSecret}, 'base64'), ${oldKey}),
              ${newKey}
            ), 'base64') AS reencrypted,
            pgp_sym_decrypt(
              decode(encode(pgp_sym_encrypt(
                pgp_sym_decrypt(decode(${row.encryptedSecret}, 'base64'), ${oldKey}),
                ${newKey}
              ), 'base64'), 'base64'),
              ${newKey}
            ) AS roundtrip
        `);
        if (!reencrypted) {
          throw new Error(
            `rotate:broker-key: row ${row.id} produced no result`,
          );
        }
        if (reencrypted.roundtrip !== reencrypted.plaintext) {
          // Should be unreachable — pgp_sym_decrypt/encrypt round-tripping
          // to a different value than it started with would mean pgcrypto
          // itself is broken, not a key problem. Fails the whole
          // transaction rather than silently accepting a corrupted rotation.
          throw new Error(
            `rotate:broker-key: round-trip mismatch on row ${row.id} — aborting, nothing committed`,
          );
        }
        await tx
          .update(brokerCredentials)
          .set({ encryptedSecret: reencrypted.reencrypted })
          .where(sql`${brokerCredentials.id} = ${row.id}`);
      }
      return rows.length;
    });

    process.stdout.write(
      `rotate:broker-key: re-encrypted ${rowCount} credential(s) — active and revoked alike — under the new key.\n` +
        `Next: set BROKER_ENCRYPTION_KEY to the new value in every environment that reads it, ` +
        `then restart. The old key now decrypts nothing — do not discard the new key.\n`,
    );
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`rotate:broker-key: failed — ${String(error)}\n`);
  process.exitCode = 1;
});
