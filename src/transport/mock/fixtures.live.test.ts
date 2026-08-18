/**
 * `seedMockEnvironment` against a real Postgres — same reasoning as every
 * other `*.live.test.ts` in this repo: upsert/idempotency behaviour isn't
 * meaningfully testable against a mock of drizzle's internals. Needs
 * `DATABASE_URL` — run manually via `pnpm test:live`, never in the default
 * `pnpm test` run.
 */
import { eq, and, isNull } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import {
  directoryProfiles,
  organizations,
  roleGrants,
} from "../../db/schema.js";
import { resolveCapabilities } from "../../identity/capabilities.js";
import { mockContacts, mockGroup, seedMockEnvironment } from "./fixtures.js";

const config = loadConfig();
let handle: DbHandle;

afterAll(async () => {
  await handle.close();
});

describe("seedMockEnvironment", () => {
  it("seeds the org, all six contacts/profiles, and grants for everyone except Aditya — idempotently", async () => {
    handle = connect(config.databaseUrl);

    const first = await seedMockEnvironment(handle.db);
    const second = await seedMockEnvironment(handle.db); // re-run — must not duplicate
    expect(second.organizationId).toBe(first.organizationId);

    const org = await handle.db.query.organizations.findFirst({
      where: eq(organizations.slug, "anya-mock"),
    });
    expect(org?.id).toBe(first.organizationId);

    const people = mockContacts();
    expect(people).toHaveLength(6);

    for (const person of people) {
      const profile = await handle.db.query.directoryProfiles.findFirst({
        where: and(
          eq(directoryProfiles.organizationId, first.organizationId),
          eq(directoryProfiles.contactJid, person.jid),
        ),
      });
      expect(profile?.displayName, person.pushName).toBe(person.pushName);
    }

    const aditya = people.find((p) => p.pushName === "Aditya");
    if (!aditya) throw new Error("expected Aditya in the mock cast");
    const adityaGrants = await handle.db.query.roleGrants.findMany({
      where: and(
        eq(roleGrants.organizationId, first.organizationId),
        eq(roleGrants.contactJid, aditya.jid),
      ),
    });
    expect(adityaGrants).toHaveLength(0);

    const priya = people.find((p) => p.pushName === "Priya");
    if (!priya) throw new Error("expected Priya in the mock cast");
    const priyaGrants = await handle.db.query.roleGrants.findMany({
      where: and(
        eq(roleGrants.organizationId, first.organizationId),
        eq(roleGrants.contactJid, priya.jid),
        isNull(roleGrants.revokedAt),
      ),
    });
    // Exactly one active grant even after seeding twice — the idempotency check.
    expect(priyaGrants).toHaveLength(1);

    const priyaCapabilities = await resolveCapabilities(
      handle.db,
      first.organizationId,
      priya.jid,
    );
    expect(priyaCapabilities.has("organiser_scope")).toBe(true); // top_lead-only capability

    const group = mockGroup();
    expect(group.participants).toHaveLength(6);
    expect(group.participants.filter((p) => p.isAdmin)).toHaveLength(1);
    // Two full seedMockEnvironment passes, each dozens of sequential DB
    // round trips (org/domains/tiers/group/6 people × contact+profile+grant)
    // — the default 5000ms is too tight against a network-hop DB (Neon),
    // same reasoning as handle-message.live.test.ts's flush() delay.
  }, 20_000);
});
