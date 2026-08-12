/**
 * Exercises `scope_grants` against a real Postgres, because the part of Phase 3
 * that can actually be wrong is SQL that no unit test can reach.
 *
 * `canShare` is pure and covered in `grants.test.ts`. What is *not* coverable
 * there is `grantedToAsker` / `grantedIntoGroup` — two hand-written `EXISTS`
 * fragments spliced into two different repositories' `WHERE` clauses, using
 * `= ANY(...)` array binds and a `::text` cast on a uuid column. Every failure
 * mode there is silent in the same direction: the fragment matches nothing, the
 * granted row simply never appears, and no error is raised. So these assertions
 * are all of the form "before the grant: absent; after the grant: present;
 * after revoke: absent again", which is the only shape that catches a fragment
 * that never matches.
 *
 * Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchArchive } from "../archive/repository.js";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  contacts,
  memories,
  messages,
  organizations,
  roleGrants,
  roleTiers,
  scopeGrants,
} from "../db/schema.js";
import { loadHeldRoleTierIds } from "../identity/index.js";
import { recallRelevantMemories } from "../memory/repository.js";
import { toJid } from "../transport/jid.js";
import type { Jid } from "../transport/types.js";
import {
  insertGrant,
  loadGrantsFor,
  revokeGrantsForResource,
} from "./grants.js";
import type { TurnScope } from "./types.js";

const config = loadConfig();
let handle: DbHandle;

// Distinct from every other `*.live.test.ts` file's fixtures — `vitest.live.
// config.ts` runs files sequentially precisely because a shared hardcoded JID
// has collided here before.
const priya = toJid("919876500131@s.whatsapp.net");
const rahul = toJid("919876500132@s.whatsapp.net");
const nobody = toJid("919876500133@s.whatsapp.net");
const groupA = toJid("120363000000000131@g.us");
const groupB = toJid("120363000000000132@g.us");

const ORG_SLUG = `grants-live-${randomUUID().slice(0, 8)}`;
let organizationId: string;
let coreTierId: string;
let sourceMessageId: string;
let priyaDmMessageId: string;

function dm(peerJid: Jid): TurnScope {
  return { kind: "dm", peerJid };
}
function inGroup(groupJid: Jid): TurnScope {
  return { kind: "group", groupJid, configured: true };
}

/** No grants, no groups, no role — the baseline every case widens from. */
function asker(
  jid: Jid,
  overrides: {
    groupJids?: ReadonlySet<Jid>;
    roleTierIds?: ReadonlySet<string>;
    isOrganiser?: boolean;
    hasRapportCapability?: boolean;
  } = {},
) {
  return {
    askerJid: jid,
    isOrganiser: overrides.isOrganiser ?? false,
    hasRapportCapability: overrides.hasRapportCapability ?? false,
    groupJids: overrides.groupJids ?? new Set<Jid>(),
    roleTierIds: overrides.roleTierIds ?? new Set<string>(),
  };
}

type MemoryKind = typeof memories.$inferInsert.kind;

async function insertPrivateMemory(content: string, kind: MemoryKind = "fact") {
  const [row] = await handle.db
    .insert(memories)
    .values({
      subjectJid: priya,
      scope: "private",
      scopeGroupJid: null,
      kind,
      content,
      sourceMessageId,
      authoredByJid: priya,
      observedAt: new Date(),
    })
    .returning({ id: memories.id });
  if (!row) throw new Error("fixture memory insert returned no row");
  return row.id;
}

async function recall(
  who: ReturnType<typeof asker>,
  turn: TurnScope,
  query: string,
) {
  return await recallRelevantMemories(handle.db, who, turn, query);
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);

  await handle.db
    .insert(contacts)
    .values([{ jid: priya }, { jid: rahul }, { jid: nobody }])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Grants Live Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  const [tier] = await handle.db
    .insert(roleTiers)
    .values({
      organizationId,
      slug: "core",
      name: "Core",
      rank: 30,
      capabilities: {},
    })
    .returning({ id: roleTiers.id });
  if (!tier) throw new Error("fixture role tier insert returned no row");
  coreTierId = tier.id;

  // Rahul holds `core`; nobody holds nothing. That difference is what the
  // role-subject grant case turns on.
  await handle.db.insert(roleGrants).values({
    organizationId,
    contactJid: rahul,
    roleTierId: coreTierId,
    reason: "grants live fixture",
    source: "manual",
  });

  const [groupMsg] = await handle.db
    .insert(messages)
    .values({
      chatId: groupA,
      senderJid: priya,
      isGroup: true,
      body: "fixture message for grants.live.test",
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!groupMsg) throw new Error("fixture group message returned no row");
  sourceMessageId = groupMsg.id;

  // A DM message: entitled to its two participants only, which is what makes
  // it the right subject for the archive grant case.
  const [dmMsg] = await handle.db
    .insert(messages)
    .values({
      chatId: priya,
      senderJid: priya,
      isGroup: false,
      body: `zephyrine ledger reconciliation ${randomUUID().slice(0, 8)}`,
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!dmMsg) throw new Error("fixture dm message returned no row");
  priyaDmMessageId = dmMsg.id;
});

afterAll(async () => {
  // `scope_grants` carries no FK on `resource_id` (deliberately — it is
  // polymorphic), so nothing cascades it. Delete it explicitly first or these
  // rows outlive the fixture they point at.
  await handle.db.delete(scopeGrants).where(
    inArray(scopeGrants.resourceId, [
      ...(await handle.db
        .select({ id: memories.id })
        .from(memories)
        .where(eq(memories.subjectJid, priya))
        .then((rows) => rows.map((r) => r.id))),
      priyaDmMessageId,
    ]),
  );
  await handle.db.delete(memories).where(eq(memories.subjectJid, priya));
  await handle.db.delete(messages).where(eq(messages.chatId, groupA));
  await handle.db.delete(messages).where(eq(messages.chatId, priya));
  // `role_grants` and `role_tiers` both cascade from the organization.
  await handle.db
    .delete(organizations)
    .where(eq(organizations.id, organizationId));
  await handle.db
    .delete(contacts)
    .where(inArray(contacts.jid, [priya, rahul, nobody]));
  await handle.close();
});

describe("grantedToAsker — person subject (live)", () => {
  it("admits a private row to the grantee, and to nobody else", async () => {
    const token = `saffronite ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);

    // Before: private is owner-only. This is the assertion that would pass
    // vacuously if the fragment never matched, so it has to be paired.
    expect(idsIn(await recall(asker(rahul), dm(rahul), token))).not.toContain(
      memoryId,
    );

    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "live test",
    });

    expect(idsIn(await recall(asker(rahul), dm(rahul), token))).toContain(
      memoryId,
    );
    // A third party is unaffected — the grant names one person.
    expect(idsIn(await recall(asker(nobody), dm(nobody), token))).not.toContain(
      memoryId,
    );
  });

  it("stops admitting it once revoked", async () => {
    const token = `cindervale ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "live test",
    });
    expect(idsIn(await recall(asker(rahul), dm(rahul), token))).toContain(
      memoryId,
    );

    const revoked = await revokeGrantsForResource(
      handle.db,
      () => new Date(),
      "memory",
      memoryId,
    );
    expect(revoked).toBe(1);
    expect(idsIn(await recall(asker(rahul), dm(rahul), token))).not.toContain(
      memoryId,
    );
  });
});

describe("grantedToAsker — role subject (live)", () => {
  it("admits the row to a tier holder and not to someone without the tier", async () => {
    const token = `quillmarsh ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "role", roleTierId: coreTierId },
      grantedByJid: priya,
      reason: "live test",
    });

    // Loaded the way production loads it, not hand-built — this also proves
    // `loadHeldRoleTierIds` and the `::text` cast in the fragment agree on the
    // uuid's textual form.
    const rahulTiers = await loadHeldRoleTierIds(
      handle.db,
      organizationId,
      rahul,
    );
    expect(rahulTiers).toContain(coreTierId);

    expect(
      idsIn(
        await recall(
          asker(rahul, { roleTierIds: rahulTiers }),
          dm(rahul),
          token,
        ),
      ),
    ).toContain(memoryId);

    const nobodyTiers = await loadHeldRoleTierIds(
      handle.db,
      organizationId,
      nobody,
    );
    expect(nobodyTiers.size).toBe(0);
    expect(
      idsIn(
        await recall(
          asker(nobody, { roleTierIds: nobodyTiers }),
          dm(nobody),
          token,
        ),
      ),
    ).not.toContain(memoryId);
  });
});

describe("grantedIntoGroup — the room half (live)", () => {
  it("makes a private row speakable in the granted group, but not a sibling group", async () => {
    const token = `brackenfell ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);

    const inBothGroups = new Set([groupA, groupB]);
    expect(
      idsIn(
        await recall(
          asker(rahul, { groupJids: inBothGroups }),
          inGroup(groupA),
          token,
        ),
      ),
    ).not.toContain(memoryId);

    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "group", groupJid: groupA },
      grantedByJid: priya,
      reason: "live test",
    });

    expect(
      idsIn(
        await recall(
          asker(rahul, { groupJids: inBothGroups }),
          inGroup(groupA),
          token,
        ),
      ),
    ).toContain(memoryId);

    // Group B was never granted. Entitlement passes (Rahul is in A, so the
    // grant reaches him) and the *room* is what refuses — exactly the
    // separation the two-axis rule exists to enforce.
    expect(
      idsIn(
        await recall(
          asker(rahul, { groupJids: inBothGroups }),
          inGroup(groupB),
          token,
        ),
      ),
    ).not.toContain(memoryId);
  });

  it("does not let a person-grant be spoken in a group", async () => {
    const token = `hollowmere ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "live test",
    });

    // Rahul may now know it. That is not permission to say it in a room.
    expect(idsIn(await recall(asker(rahul), dm(rahul), token))).toContain(
      memoryId,
    );
    expect(
      idsIn(
        await recall(
          asker(rahul, { groupJids: new Set([groupA]) }),
          inGroup(groupA),
          token,
        ),
      ),
    ).not.toContain(memoryId);
  });

  it("does not count a row it admitted as room-blocked", async () => {
    const token = `thistledown ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "group", groupJid: groupA },
      grantedByJid: priya,
      reason: "live test",
    });

    // Showing the row *and* saying "1 match can't be shown here" would be a
    // self-contradicting reply, and the count is what the model is told.
    const result = await recall(
      asker(rahul, { groupJids: new Set([groupA]) }),
      inGroup(groupA),
      token,
    );
    expect(result.rows.map((r) => r.id)).toContain(memoryId);
    expect(result.roomBlockedCount).toBe(0);
  });
});

describe("a grant beats the rapport class gate (live)", () => {
  it("admits a granted rapport row to someone without ask_rapport_memory", async () => {
    const token = `windlebrook ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(
      `priya knows ${token}`,
      "rapport",
    );

    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "live test",
    });

    // Without the exception the share would be accepted, recorded, and then
    // silently never surface — the failure mode where someone believes they
    // shared something and did not.
    expect(
      idsIn(
        await recall(
          asker(rahul, { hasRapportCapability: false }),
          dm(rahul),
          token,
        ),
      ),
    ).toContain(memoryId);
  });
});

describe("archive grants (live)", () => {
  it("admits a DM message to the grantee, and revokes cleanly", async () => {
    const [row] = await handle.db
      .select({ body: messages.body })
      .from(messages)
      .where(eq(messages.id, priyaDmMessageId));
    const query = row?.body ?? "";
    expect(query.length).toBeGreaterThan(0);

    const before = await searchArchive(
      handle.db,
      askerFor(rahul),
      dm(rahul),
      query,
    );
    expect(before.map((r) => r.messageId)).not.toContain(priyaDmMessageId);

    await insertGrant(handle.db, {
      resourceKind: "message",
      resourceId: priyaDmMessageId,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "live test",
    });

    const after = await searchArchive(
      handle.db,
      askerFor(rahul),
      dm(rahul),
      query,
    );
    expect(after.map((r) => r.messageId)).toContain(priyaDmMessageId);

    await revokeGrantsForResource(
      handle.db,
      () => new Date(),
      "message",
      priyaDmMessageId,
    );
    const afterRevoke = await searchArchive(
      handle.db,
      askerFor(rahul),
      dm(rahul),
      query,
    );
    expect(afterRevoke.map((r) => r.messageId)).not.toContain(priyaDmMessageId);
  });
});

describe("insertGrant idempotency (live)", () => {
  it("returns created:false on the second identical share and writes one row", async () => {
    const memoryId = await insertPrivateMemory(
      `priya knows fenwater ${randomUUID().slice(0, 8)}`,
    );
    const subject = { kind: "person", jid: rahul } as const;

    const first = await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject,
      grantedByJid: priya,
      reason: "first",
    });
    const second = await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject,
      grantedByJid: rahul,
      reason: "second, by someone else",
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);

    // The point of idempotency: revoking once must fully un-share. Two rows
    // would leave the second quietly still granting access.
    const grants = await loadGrantsFor(handle.db, "memory", [memoryId]);
    expect(grants.get(memoryId)).toHaveLength(1);
  });
});

function idsIn(result: Awaited<ReturnType<typeof recall>>): readonly string[] {
  return result.rows.map((r) => r.id);
}

function askerFor(jid: Jid) {
  return {
    askerJid: jid,
    groupJids: new Set<Jid>(),
    roleTierIds: new Set<string>(),
  };
}
