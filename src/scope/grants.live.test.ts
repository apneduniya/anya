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
  chapterGroups,
  contacts,
  directoryProfiles,
  memories,
  messages,
  organizations,
  roleGrants,
  roleTiers,
  scopeGrants,
} from "../db/schema.js";
import { loadHeldRoleTierIds } from "../identity/index.js";
import {
  forgetMemory,
  insertMemory,
  recallRelevantMemories,
} from "../memory/repository.js";
import { toJid } from "../transport/jid.js";
import type { Jid } from "../transport/types.js";
import {
  insertGrant,
  loadGrantsFor,
  revokeGrantsForResource,
} from "./grants.js";
import { describeAudience } from "./audience.js";
import { resolveShareTarget, shareMemory } from "./share.js";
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

  await handle.db.insert(chapterGroups).values([
    { organizationId, jid: groupA, label: "Design" },
    { organizationId, jid: groupB, label: "Web3" },
  ]);

  // Two people whose display names collide — the ambiguity case has to be real
  // data, not a stubbed count, or it proves nothing about the query.
  await handle.db.insert(directoryProfiles).values([
    {
      organizationId,
      contactJid: rahul,
      displayName: "Rahul Iyer",
      sourceSystem: "test",
    },
    {
      organizationId,
      contactJid: nobody,
      displayName: "Rahul Iyer",
      sourceSystem: "test",
    },
  ]);
  await handle.db.insert(directoryProfiles).values({
    organizationId,
    contactJid: priya,
    displayName: "Priya Nair",
    sourceSystem: "test",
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

describe("resolveShareTarget (live)", () => {
  it("resolves a group by its label, case-insensitively", async () => {
    const result = await resolveShareTarget(handle.db, organizationId, {
      kind: "group",
      label: "  design  ",
    });
    expect(result).toEqual({
      ok: true,
      subject: { kind: "group", groupJid: groupA },
    });
  });

  it("resolves a role by its slug", async () => {
    const result = await resolveShareTarget(handle.db, organizationId, {
      kind: "role",
      roleSlug: "Core",
    });
    expect(result).toEqual({
      ok: true,
      subject: { kind: "role", roleTierId: coreTierId },
    });
  });

  it("refuses an unknown name rather than matching something close", async () => {
    // "Designs" is one character from a real group. A prefix or trigram match
    // would resolve it; sharing a private fact with the wrong room is not
    // recoverable, so exact-match-or-refuse is the only safe rule here.
    expect(
      await resolveShareTarget(handle.db, organizationId, {
        kind: "group",
        label: "Designs",
      }),
    ).toEqual({ ok: false, failure: "target_not_found" });
  });

  it("refuses two people with the same name instead of picking one", async () => {
    expect(
      await resolveShareTarget(handle.db, organizationId, {
        kind: "person",
        name: "Rahul Iyer",
      }),
    ).toEqual({ ok: false, failure: "target_ambiguous" });
  });
});

describe("shareMemory end to end (live)", () => {
  it("lets an owner share their own row with a group they are in, and it then surfaces there", async () => {
    const token = `larkspur ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);

    const outcome = await shareMemory(
      handle.db,
      // No capability at all: rule 1 is consent, not permission.
      {
        jid: priya,
        isOrganiser: false,
        groupJids: new Set([groupA]),
        roleTierIds: new Set<string>(),
      },
      {
        organizationId,
        memoryId,
        target: { kind: "group", label: "Design" },
        hasShareCapability: false,
        reason: "live test",
      },
    );
    expect(outcome).toEqual({
      ok: true,
      created: true,
      subject: { kind: "group", groupJid: groupA },
    });

    // The whole point of the share: it has to be *readable* afterwards. A grant
    // row that no query picks up is the failure mode this pairing exists to
    // catch.
    expect(
      idsIn(
        await recall(
          asker(rahul, { groupJids: new Set([groupA]) }),
          inGroup(groupA),
          token,
        ),
      ),
    ).toContain(memoryId);
  });

  it("refuses to share into a group the sharer is not in", async () => {
    const token = `mossbank ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    expect(
      await shareMemory(
        handle.db,
        {
          jid: priya,
          isOrganiser: false,
          groupJids: new Set([groupA]),
          roleTierIds: new Set<string>(),
        },
        {
          organizationId,
          memoryId,
          target: { kind: "group", label: "Web3" },
          hasShareCapability: true,
          reason: "live test",
        },
      ),
    ).toEqual({ ok: false, failure: "target_group_not_joined" });
  });

  it("refuses someone else's row without memory_promote, and allows it with", async () => {
    const token = `alderfen ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    const organiser = {
      jid: rahul,
      isOrganiser: true,
      groupJids: new Set([groupA]),
      roleTierIds: new Set<string>(),
    };

    // Rahul is an organiser and still cannot *see* Priya's private row — §6 Q1
    // removed that bypass — so the honest refusal is "not visible", not "no
    // permission". Getting this wrong in the other direction would be a leak.
    expect(
      await shareMemory(handle.db, organiser, {
        organizationId,
        memoryId,
        target: { kind: "person", name: "Priya Nair" },
        hasShareCapability: true,
        reason: "live test",
      }),
    ).toEqual({ ok: false, failure: "not_visible_to_sharer" });

    // Make it a group row Rahul genuinely can see, and the capability is then
    // what decides.
    const [groupRow] = await handle.db
      .insert(memories)
      .values({
        subjectJid: priya,
        scope: "group",
        scopeGroupJid: groupA,
        kind: "fact",
        content: `design group knows ${token}`,
        sourceMessageId,
        authoredByJid: priya,
        observedAt: new Date(),
      })
      .returning({ id: memories.id });
    if (!groupRow) throw new Error("fixture insert returned no row");

    expect(
      await shareMemory(
        handle.db,
        { ...organiser, groupJids: new Set([groupA]) },
        {
          organizationId,
          memoryId: groupRow.id,
          target: { kind: "person", name: "Priya Nair" },
          hasShareCapability: false,
          reason: "live test",
        },
      ),
    ).toEqual({ ok: false, failure: "not_owner_and_no_capability" });

    expect(
      await shareMemory(
        handle.db,
        { ...organiser, groupJids: new Set([groupA]) },
        {
          organizationId,
          memoryId: groupRow.id,
          target: { kind: "person", name: "Priya Nair" },
          hasShareCapability: true,
          reason: "live test",
        },
      ),
    ).toMatchObject({ ok: true, created: true });
  });

  it("blocks re-sharing something the sharer only reached through a grant", async () => {
    const token = `thornwick ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "first-hand share to rahul",
    });

    // Rahul can see it, holds the capability, is in the target group — and
    // still cannot pass it on. This is rule 4, and it is the one rule whose
    // absence would make every other rule pointless over two hops.
    expect(
      await shareMemory(
        handle.db,
        {
          jid: rahul,
          isOrganiser: false,
          groupJids: new Set([groupA]),
          roleTierIds: new Set<string>(),
        },
        {
          organizationId,
          memoryId,
          target: { kind: "group", label: "Design" },
          hasShareCapability: true,
          reason: "live test",
        },
      ),
    ).toEqual({ ok: false, failure: "reached_via_grant_only" });
  });

  it("reports a tombstoned row as absent rather than as refused", async () => {
    const token = `emberly ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await handle.db
      .update(memories)
      .set({ forgottenReason: "live test" })
      .where(eq(memories.id, memoryId));

    // Saying "you may not share that" would confirm the row exists. It is gone
    // as far as anyone outside the ledger is concerned.
    expect(
      await shareMemory(
        handle.db,
        {
          jid: priya,
          isOrganiser: false,
          groupJids: new Set([groupA]),
          roleTierIds: new Set<string>(),
        },
        {
          organizationId,
          memoryId,
          target: { kind: "group", label: "Design" },
          hasShareCapability: false,
          reason: "live test",
        },
      ),
    ).toEqual({ ok: false, failure: "memory_not_found" });
  });

  it("reports an already-shared row as unchanged rather than as done", async () => {
    const token = `fennhollow ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    const sharer = {
      jid: priya,
      isOrganiser: false,
      groupJids: new Set([groupA]),
      roleTierIds: new Set<string>(),
    };
    const request = {
      organizationId,
      memoryId,
      target: { kind: "group", label: "Design" } as const,
      hasShareCapability: false,
      reason: "live test",
    };

    expect(await shareMemory(handle.db, sharer, request)).toMatchObject({
      ok: true,
      created: true,
    });
    // Anya must not say "done" when nothing happened — the audit trail would
    // disagree with what she said.
    expect(await shareMemory(handle.db, sharer, request)).toMatchObject({
      ok: true,
      created: false,
    });
  });
});

describe("forgetting a shared row revokes its shares (live, S32)", () => {
  it("stops the share as well as the row, and says how many it stopped", async () => {
    const token = `gorsewend ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "group", groupJid: groupA },
      grantedByJid: priya,
      reason: "shared before forgetting",
    });
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "and shared again",
    });

    expect(
      idsIn(
        await recall(
          asker(rahul, { groupJids: new Set([groupA]) }),
          inGroup(groupA),
          token,
        ),
      ),
    ).toContain(memoryId);

    const outcome = await forgetMemory(
      handle.db,
      priya,
      memoryId,
      "live test",
      new Date(),
    );
    expect(outcome).toEqual({ result: "forgotten", grantsRevoked: 2 });

    // Both halves have to be gone. Recall filters on `forgottenReason`, so the
    // row would vanish either way — the assertion that actually matters is that
    // no live grant is left pointing at it.
    const remaining = await loadGrantsFor(handle.db, "memory", [memoryId]);
    expect(remaining.get(memoryId)).toBeUndefined();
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

  it("revokes nothing when the forget itself was refused", async () => {
    const token = `salterby ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "priya's share of priya's row",
    });

    // Rahul naming Priya's id must not un-share it. Without the guard, "forget"
    // would be a way to strip anyone's shares by id alone — the same hole the
    // subjectJid filter closes for the tombstone itself.
    const outcome = await forgetMemory(
      handle.db,
      rahul,
      memoryId,
      "attempted by the wrong person",
      new Date(),
    );
    expect(outcome).toEqual({
      result: "not_found_or_not_yours",
      grantsRevoked: 0,
    });
    expect(
      (await loadGrantsFor(handle.db, "memory", [memoryId])).get(memoryId),
    ).toHaveLength(1);
  });
});

describe("superseding a shared row revokes its shares too (live, S32)", () => {
  it("revokes on supersession, which is the path that actually happens", async () => {
    const token = `ryewater ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "group", groupJid: groupA },
      grantedByJid: priya,
      reason: "shared before being corrected",
    });

    // A later correction supersedes it — exactly what the extractor does when
    // someone restates a fact, and what left a live grant behind before this.
    await insertMemory(
      handle.db,
      {
        subjectJid: priya,
        scope: "private",
        scopeGroupJid: null,
        kind: "correction",
        content: `priya no longer knows ${token}`,
        sourceMessageId,
        authoredByJid: priya,
        observedAt: new Date(),
      },
      { id: memoryId, allowedSupersedeIds: new Set([memoryId]) },
    );

    expect(
      (await loadGrantsFor(handle.db, "memory", [memoryId])).get(memoryId),
    ).toBeUndefined();
  });
});

describe("describeAudience — who can see this (live, S32)", () => {
  it("names the base audience and every active share, never a JID", async () => {
    const token = `oakhollow ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "group", groupJid: groupA },
      grantedByJid: priya,
      reason: "live test",
    });
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "role", roleTierId: coreTierId },
      grantedByJid: priya,
      reason: "live test",
    });

    const result = await describeAudience(
      handle.db,
      {
        jid: priya,
        isOrganiser: false,
        groupJids: new Set([groupA]),
        roleTierIds: new Set(),
      },
      dm(priya),
      memoryId,
      organizationId,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.baseAudience).toBe("only you");
    expect(result.sharedWith).toContain("Design");
    expect(result.sharedWith).toContain("everyone who is Core");

    // A JID is a phone number. Answering "who can see this" with one would hand
    // over contact details in exchange for information the asker already had.
    for (const line of [result.baseAudience, ...result.sharedWith]) {
      expect(line).not.toMatch(/@s\.whatsapp\.net|@g\.us|\d{10}/);
    }
  });

  it("says a row has not been shared, rather than staying silent about it", async () => {
    const memoryId = await insertPrivateMemory(
      `priya knows quiet ${randomUUID().slice(0, 8)}`,
    );
    const result = await describeAudience(
      handle.db,
      {
        jid: priya,
        isOrganiser: false,
        groupJids: new Set(),
        roleTierIds: new Set(),
      },
      dm(priya),
      memoryId,
      organizationId,
    );
    expect(result.ok && result.sharedWith).toEqual([]);
  });

  it("refuses identically whether the row is invisible or absent", async () => {
    // Three different truths — not yours, not sayable here, does not exist —
    // collapse to one answer, because the difference between them is what a
    // prober is fishing for.
    const someoneElses = await insertPrivateMemory(
      `priya knows secret ${randomUUID().slice(0, 8)}`,
    );
    const stranger = {
      jid: rahul,
      isOrganiser: false,
      groupJids: new Set<Jid>(),
      roleTierIds: new Set<string>(),
    };

    const notYours = await describeAudience(
      handle.db,
      stranger,
      dm(rahul),
      someoneElses,
      organizationId,
    );
    const absent = await describeAudience(
      handle.db,
      stranger,
      dm(rahul),
      randomUUID(),
      organizationId,
    );
    expect(notYours).toEqual(absent);
    expect(notYours.ok).toBe(false);
  });
});

/**
 * `shareMemory` with a **role** target, which had no end-to-end coverage at all.
 * `resolveShareTarget` was tested (it resolves a slug) and `insertGrant` was
 * tested (it accepts a role subject), but the full path through `canShare` —
 * which is where a missing rule would show — was exercised by nothing.
 *
 * Best case to worst, and the first case is the one that decides the design: an
 * ordinary member sharing with a role they do **not** hold must be allowed, or
 * "hand this to the organisers" becomes impossible for anyone who is not already
 * an organiser. See `canShare`'s note on why roles carry no attenuation rule.
 */
describe("shareMemory to a role (live)", () => {
  it("lets an owner share their own row with a role they do NOT hold", async () => {
    const token = `verrindale ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);

    // Priya holds no tiers at all here — deliberately.
    const outcome = await shareMemory(
      handle.db,
      {
        jid: priya,
        isOrganiser: false,
        groupJids: new Set([groupA]),
        roleTierIds: new Set<string>(),
      },
      {
        organizationId,
        memoryId,
        target: { kind: "role", roleSlug: "core" },
        hasShareCapability: false,
        reason: "live test",
      },
    );
    expect(outcome).toEqual({
      ok: true,
      created: true,
      subject: { kind: "role", roleTierId: coreTierId },
    });

    // And it reaches a tier holder. Rahul holds core (fixture), Priya does not.
    expect(
      idsIn(
        await recall(
          asker(rahul, { roleTierIds: new Set([coreTierId]) }),
          dm(rahul),
          token,
        ),
      ),
    ).toContain(memoryId);
  });

  it("does not reach someone who holds no matching tier", async () => {
    const token = `oakenshaw ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await shareMemory(
      handle.db,
      {
        jid: priya,
        isOrganiser: false,
        groupJids: new Set([groupA]),
        roleTierIds: new Set<string>(),
      },
      {
        organizationId,
        memoryId,
        target: { kind: "role", roleSlug: "core" },
        hasShareCapability: false,
        reason: "live test",
      },
    );

    expect(
      idsIn(
        await recall(
          asker(rahul, { roleTierIds: new Set<string>() }),
          dm(rahul),
          token,
        ),
      ),
    ).not.toContain(memoryId);
  });

  it("cannot widen a room — a role share is speakable nowhere new", async () => {
    // The property `canShare`'s role note depends on, asserted rather than
    // assumed: `grantedIntoGroup` matches only `subject_kind = 'group'`, so a
    // role grant must pass entitlement and leave the room untouched.
    const token = `farrowgate ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await shareMemory(
      handle.db,
      {
        jid: priya,
        isOrganiser: false,
        groupJids: new Set([groupA]),
        roleTierIds: new Set<string>(),
      },
      {
        organizationId,
        memoryId,
        target: { kind: "role", roleSlug: "core" },
        hasShareCapability: false,
        reason: "live test",
      },
    );

    const holder = asker(rahul, {
      groupJids: new Set([groupA]),
      roleTierIds: new Set([coreTierId]),
    });
    // Readable in his DM...
    expect(idsIn(await recall(holder, dm(rahul), token))).toContain(memoryId);
    // ...and not speakable in a group, tier or no tier.
    expect(idsIn(await recall(holder, inGroup(groupA), token))).not.toContain(
      memoryId,
    );
  });

  it("refuses someone else's row without the capability, and allows it with", async () => {
    const token = `pyrewood ${randomUUID().slice(0, 8)}`;
    const [groupRow] = await handle.db
      .insert(memories)
      .values({
        subjectJid: priya,
        scope: "group",
        scopeGroupJid: groupA,
        kind: "fact",
        content: `design group knows ${token}`,
        sourceMessageId,
        authoredByJid: priya,
        observedAt: new Date(),
      })
      .returning({ id: memories.id });
    if (!groupRow) throw new Error("fixture insert returned no row");

    const sharer = {
      jid: rahul,
      isOrganiser: false,
      groupJids: new Set([groupA]),
      roleTierIds: new Set<string>(),
    };
    const request = {
      organizationId,
      memoryId: groupRow.id,
      target: { kind: "role", roleSlug: "core" } as const,
      reason: "live test",
    };

    expect(
      await shareMemory(handle.db, sharer, {
        ...request,
        hasShareCapability: false,
      }),
    ).toEqual({ ok: false, failure: "not_owner_and_no_capability" });

    expect(
      await shareMemory(handle.db, sharer, {
        ...request,
        hasShareCapability: true,
      }),
    ).toMatchObject({ ok: true, created: true });
  });

  it("refuses an unknown role name rather than matching something close", async () => {
    const memoryId = await insertPrivateMemory(
      `priya knows ${randomUUID().slice(0, 8)}`,
    );
    expect(
      await shareMemory(
        handle.db,
        {
          jid: priya,
          isOrganiser: false,
          groupJids: new Set([groupA]),
          roleTierIds: new Set<string>(),
        },
        {
          organizationId,
          memoryId,
          target: { kind: "role", roleSlug: "cores" },
          hasShareCapability: true,
          reason: "live test",
        },
      ),
    ).toEqual({ ok: false, failure: "target_not_found" });
  });

  it("still refuses to pass along a row reached only through a grant", async () => {
    // Rule 4 via a role target, which the group-target test covers separately.
    const token = `illsmere ${randomUUID().slice(0, 8)}`;
    const memoryId = await insertPrivateMemory(`priya knows ${token}`);
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "first-hand share to rahul",
    });

    expect(
      await shareMemory(
        handle.db,
        {
          jid: rahul,
          isOrganiser: false,
          groupJids: new Set([groupA]),
          roleTierIds: new Set([coreTierId]),
        },
        {
          organizationId,
          memoryId,
          target: { kind: "role", roleSlug: "core" },
          hasShareCapability: true,
          reason: "live test",
        },
      ),
    ).toEqual({ ok: false, failure: "reached_via_grant_only" });
  });
});
