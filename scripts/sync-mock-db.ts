#!/usr/bin/env node
/**
 * Copies real identity/org-structure data — never chat content — into a
 * SEPARATE database `pnpm mock:whatsapp` is safe to write to.
 *
 * Usage: `pnpm sync:mock-db`
 *
 * ## The incident this exists to prevent a repeat of
 *
 * 2026-08-20/21: `scripts/mock-whatsapp.ts` gained `src/transport/mock/
 * real-cast.ts` so testing could use real people's real names instead of a
 * separate fabricated cast — a genuinely good idea (the operator's own
 * explicit ask, to stop mock and real data from drifting apart and
 * "hallucinating" against each other). But `real-cast.ts` only ever READS
 * `directory_profiles`/`chapter_groups`; nothing changed about where the
 * *writes* a test turn makes actually landed — `recordInboundMessage`/
 * `recordOutboundMessage`, memory extraction, `create_automation` all kept
 * writing through the exact same `DATABASE_URL` as real production, because
 * that is the only database connection this codebase has ever had.
 *
 * The result, found live: eleven fabricated test messages ("scheduling test
 * ping v2/v3/v4", Anya's own fake confirmation replies) ended up as real rows
 * in the real 51-member chapter group's real `messages` table, alongside six
 * matching `pending_confirmations` rows. One of the eleven was then recalled
 * by `agent/context.ts`'s `recentHistoryBlock` during a genuine later
 * conversation and repeated by the *real*, live, production Anya to an
 * actual chapter member as if it had really happened — a real person saw a
 * hallucinated automation attempt that never occurred, sourced entirely from
 * a testing session. This is exactly the failure mode "mock and real data
 * must never intermix" describes, just discovered the hard way: the read
 * side (`real-cast.ts`) was isolated correctly, the write side was not
 * isolated at all.
 *
 * ## The fix, in two parts
 *
 * 1. `MOCK_DATABASE_URL` (config/index.ts) is a real, separate Postgres —
 *    `docker compose --profile mock-db up -d` runs a free local one.
 *    `scripts/mock-whatsapp.ts` refuses to start without it, and refuses to
 *    start if it resolves to the same value as `DATABASE_URL` — see that
 *    file's `assertMockDatabaseIsSeparate`. Every write a mock turn makes
 *    lands there, physically incapable of reaching a table the real
 *    production process reads from, no matter what the mock turn's own logic
 *    does — this is a stronger guarantee than filtering rows by a "this is
 *    fake" marker at read time, which is exactly the kind of thing one
 *    missed call site (as this incident was) silently defeats.
 * 2. This script: copies real `organizations`/`domains`/`role_tiers`/
 *    `contacts`/`directory_profiles`/`chapter_groups`/`group_participants`/
 *    `role_grants` — real names, real roles, real group membership, so
 *    `real-cast.ts` still has genuine data to read — into that separate
 *    database, upserting by each table's own natural key so re-running after
 *    real people/roles/groups change is the intended, idempotent workflow.
 *
 * ## What this deliberately never copies
 *
 * `messages`, `memories`, `automations`, `automation_events`,
 * `pending_confirmations`, `attachments`, `scope_grants`, `workspaces`,
 * `broker_credentials`, `usage_records`, every `pipedream_*` table. Nothing
 * here is needed for realistic *identity* testing, and several of them are
 * exactly the categories this org's own confidentiality rules single out
 * (real chat content, real credentials, real third-party account links) — a
 * mock database that never receives them at all cannot leak them, which is a
 * stronger property than trusting every future read path to filter correctly.
 */
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { eq } from "drizzle-orm";
import { loadConfig } from "../src/config/index.js";
import { connect, type Db } from "../src/db/index.js";
import {
  organizations,
  domains,
  roleTiers,
  contacts,
  directoryProfiles,
  chapterGroups,
  groupParticipants,
  roleGrants,
} from "../src/db/schema.js";

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.mockDatabaseUrl) {
    process.stderr.write(
      "MOCK_DATABASE_URL is not set — nothing to sync into. See .env.example.\n",
    );
    process.exitCode = 1;
    return;
  }
  if (config.mockDatabaseUrl === config.databaseUrl) {
    // The one config mistake this whole fix exists to make impossible to act
    // on silently: syncing "into" the real database would just be a no-op at
    // best, and papers over the exact misconfiguration `mock-whatsapp.ts`'s
    // own safety check also refuses to run under.
    process.stderr.write(
      "MOCK_DATABASE_URL is identical to DATABASE_URL — refusing to run. " +
        "These must be two different databases; see .env.example.\n",
    );
    process.exitCode = 1;
    return;
  }

  const real = connect(config.databaseUrl);
  const mock = connect(config.mockDatabaseUrl);
  try {
    process.stdout.write("Migrating the mock database's schema...\n");
    await migrate(mock.db, { migrationsFolder: "./drizzle" });

    const orgs = await real.db.select().from(organizations);
    let orgCount = 0;
    let domainCount = 0;
    let tierCount = 0;
    let groupCount = 0;
    let contactCount = 0;
    let profileCount = 0;
    let participantCount = 0;
    let grantCount = 0;

    for (const org of orgs) {
      await upsertOrganization(mock.db, org);
      orgCount++;

      const orgDomains = await real.db
        .select()
        .from(domains)
        .where(eq(domains.organizationId, org.id));
      for (const domain of orgDomains) {
        await upsertDomain(mock.db, domain);
        domainCount++;
      }

      const orgTiers = await real.db
        .select()
        .from(roleTiers)
        .where(eq(roleTiers.organizationId, org.id));
      for (const tier of orgTiers) {
        await upsertRoleTier(mock.db, tier);
        tierCount++;
      }

      const orgGroups = await real.db
        .select()
        .from(chapterGroups)
        .where(eq(chapterGroups.organizationId, org.id));
      for (const group of orgGroups) {
        await upsertChapterGroup(mock.db, group);
        groupCount++;
      }

      const orgProfiles = await real.db
        .select()
        .from(directoryProfiles)
        .where(eq(directoryProfiles.organizationId, org.id));
      for (const profile of orgProfiles) {
        // A directory profile's own contact row first — the FK this table
        // depends on, and never guaranteed already present in a fresh mock
        // database.
        const [contact] = await real.db
          .select()
          .from(contacts)
          .where(eq(contacts.jid, profile.contactJid));
        if (contact) {
          await upsertContact(mock.db, contact);
          contactCount++;
        }
        await upsertDirectoryProfile(mock.db, profile);
        profileCount++;
      }

      // Every current participant of one of this organization's own groups —
      // not every contact this database has ever seen, which would pull in
      // people from groups Anya isn't even configured for here.
      for (const group of orgGroups) {
        const participants = await real.db
          .select()
          .from(groupParticipants)
          .where(eq(groupParticipants.groupJid, group.jid));
        for (const participant of participants) {
          const [contact] = await real.db
            .select()
            .from(contacts)
            .where(eq(contacts.jid, participant.contactJid));
          if (contact) {
            await upsertContact(mock.db, contact);
            contactCount++;
          }
          await upsertGroupParticipant(mock.db, participant);
          participantCount++;
        }
      }

      // No natural key exists on this table (role_grants.ts's own doc
      // comment: preventing a duplicate active grant is an application-level
      // check, not a DB constraint) — a plain replace-this-org's-rows rather
      // than an upsert. Safe: nothing in the mock database's own test data
      // (messages/memories/automations) references role_grants at all, so
      // this never touches anything a mock testing session created.
      await mock.db.delete(roleGrants).where(eq(roleGrants.organizationId, org.id));
      const orgGrants = await real.db
        .select()
        .from(roleGrants)
        .where(eq(roleGrants.organizationId, org.id));
      if (orgGrants.length > 0) {
        await mock.db.insert(roleGrants).values(orgGrants);
        grantCount += orgGrants.length;
      }
    }

    process.stdout.write(
      `Synced ${orgCount} organization(s), ${domainCount} domain(s), ${tierCount} role tier(s), ` +
        `${groupCount} group(s), ${contactCount} contact(s), ${profileCount} directory profile(s), ` +
        `${participantCount} group membership(s), ${grantCount} role grant(s).\n` +
        "No messages, memories, automations, or credentials were touched — this script never reads them.\n",
    );
  } finally {
    await real.close();
    await mock.close();
  }
}

async function upsertOrganization(db: Db, row: typeof organizations.$inferSelect): Promise<void> {
  await db
    .insert(organizations)
    .values(row)
    .onConflictDoUpdate({ target: organizations.slug, set: row });
}

async function upsertDomain(db: Db, row: typeof domains.$inferSelect): Promise<void> {
  await db
    .insert(domains)
    .values(row)
    .onConflictDoUpdate({
      target: [domains.organizationId, domains.slug],
      set: row,
    });
}

async function upsertRoleTier(db: Db, row: typeof roleTiers.$inferSelect): Promise<void> {
  await db
    .insert(roleTiers)
    .values(row)
    .onConflictDoUpdate({
      target: [roleTiers.organizationId, roleTiers.slug],
      set: row,
    });
}

async function upsertChapterGroup(db: Db, row: typeof chapterGroups.$inferSelect): Promise<void> {
  await db
    .insert(chapterGroups)
    .values(row)
    .onConflictDoUpdate({
      target: [chapterGroups.organizationId, chapterGroups.jid],
      set: row,
    });
}

async function upsertContact(db: Db, row: typeof contacts.$inferSelect): Promise<void> {
  await db.insert(contacts).values(row).onConflictDoUpdate({ target: contacts.jid, set: row });
}

async function upsertDirectoryProfile(
  db: Db,
  row: typeof directoryProfiles.$inferSelect,
): Promise<void> {
  await db
    .insert(directoryProfiles)
    .values(row)
    .onConflictDoUpdate({
      target: [directoryProfiles.organizationId, directoryProfiles.contactJid],
      set: row,
    });
}

async function upsertGroupParticipant(
  db: Db,
  row: typeof groupParticipants.$inferSelect,
): Promise<void> {
  await db
    .insert(groupParticipants)
    .values(row)
    .onConflictDoUpdate({
      target: [groupParticipants.groupJid, groupParticipants.contactJid],
      set: row,
    });
}

main().catch((err: unknown) => {
  process.stderr.write(`sync-mock-db failed: ${String(err)}\n`);
  process.exitCode = 1;
});
