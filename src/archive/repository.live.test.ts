import type { TurnScope } from "../scope/index.js";
import { insertGrant, revokeGrantsForResource } from "../scope/index.js";
/**
 * Proves the archive's safety-critical property against a real Postgres:
 * a DM message is visible only to its own participant or an asker who
 * counts as the organiser role, while a group message is visible to
 * anyone — this is the exact property the chat archive plan's DM-privacy
 * decision depends on (see that plan's callout on why a naive "span
 * everything" search would leak private conversations). Also proves
 * full-text matching over both message body and attachment file name.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  attachments,
  contacts,
  messages,
  organizations,
  roleTiers,
  scopeGrants,
} from "../db/schema.js";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { toJid } from "../transport/jid.js";
import type { Jid } from "../transport/types.js";
import { searchArchive, type ArchiveAsker } from "./repository.js";

const config = loadConfig();
let handle: DbHandle;

const priya = toJid("919876500101@s.whatsapp.net");
const rahul = toJid("919876500102@s.whatsapp.net");
/** Search from the asker's own DM — the narrowest room, so every assertion
 * below is about entitlement rather than the room half. */
const dmTurn: TurnScope = {
  kind: "dm",
  peerJid: toJid("919876500999@s.whatsapp.net"),
};

const groupChatId = "120363000000000101@g.us";
const priyaDmChatId = priya; // WhatsApp: a DM's chatId IS the peer's own jid

async function insertMessage(overrides: {
  chatId: string;
  isGroup: boolean;
  senderJid: Jid;
  body: string;
}): Promise<string> {
  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId: overrides.chatId,
      senderJid: overrides.senderJid,
      isGroup: overrides.isGroup,
      body: overrides.body,
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  return row.id;
}

/** A real tier, not a random uuid: `scope_grants.subject_role_tier_id` is a
 * foreign key to `role_tiers`, which the first version of the role test learned
 * the hard way. Worth keeping as a fixture rather than working around — the
 * constraint is correct, and a grant naming a tier that does not exist should be
 * impossible to write. */
let organizationId: string | null = null;
let roleTierId: string | null = null;

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([{ jid: priya }, { jid: rahul }])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({
      slug: `archive-grants-${randomUUID().slice(0, 8)}`,
      name: "Archive Grants Fixture",
    })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  const [tier] = await handle.db
    .insert(roleTiers)
    .values({
      organizationId: org.id,
      slug: "core",
      name: "Core Member",
      rank: 10,
    })
    .returning({ id: roleTiers.id });
  if (!tier) throw new Error("fixture role tier insert returned no row");
  roleTierId = tier.id;
});

afterAll(async () => {
  const rows = await handle.db
    .select({ id: messages.id })
    .from(messages)
    .where(inArray(messages.senderJid, [priya, rahul]));
  for (const row of rows) {
    await handle.db
      .delete(attachments)
      .where(eq(attachments.messageId, row.id));
  }
  // Before the contacts: `scope_grants.granted_by_jid` is a foreign key to
  // `contacts`, so leaving a grant behind makes the contact delete fail and takes
  // the whole file's teardown down with it. Added when this file started
  // inserting grants.
  await handle.db
    .delete(scopeGrants)
    .where(inArray(scopeGrants.grantedByJid, [priya, rahul]));
  await handle.db
    .delete(messages)
    .where(inArray(messages.senderJid, [priya, rahul]));
  if (roleTierId !== null) {
    await handle.db.delete(roleTiers).where(eq(roleTiers.id, roleTierId));
  }
  if (organizationId !== null) {
    await handle.db
      .delete(organizations)
      .where(eq(organizations.id, organizationId));
  }
  await handle.db.delete(contacts).where(eq(contacts.jid, priya));
  await handle.db.delete(contacts).where(eq(contacts.jid, rahul));
  await handle.close();
});

describe("searchArchive — group vs DM visibility (live)", () => {
  it("shows a group message to anyone, subject or not", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: groupChatId,
      isGroup: true,
      senderJid: priya,
      body: `group message ${marker} about the venue`,
    });

    const results = await searchArchive(
      handle.db,
      {
        askerJid: rahul,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      marker,
    );
    expect(results.some((r) => r.body.includes(marker))).toBe(true);
  });

  it("hides a DM message from someone who isn't the participant and isn't an organiser", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `private dm content ${marker}`,
    });

    const results = await searchArchive(
      handle.db,
      {
        askerJid: rahul,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      marker,
    );
    expect(results.some((r) => r.body.includes(marker))).toBe(false);
  });

  it("shows a DM message to its own participant", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `priya's own dm ${marker}`,
    });

    const results = await searchArchive(
      handle.db,
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      marker,
    );
    expect(results.some((r) => r.body.includes(marker))).toBe(true);
  });

  // Inverted 2026-08-12 (plan 0001 §6 Q1). This asserted the opposite: that
  // holding the organiser role made every private DM in the archive
  // searchable, verbatim. That bypass was the largest privacy surface in the
  // system, appeared in no ADR, and is now gone — there is no role, Creator
  // included, that reads a conversation it was not part of.
  it("hides a DM message from everyone but its own participant, including an organiser", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `private dm ${marker}`,
    });

    const asOrganiser = await searchArchive(
      handle.db,
      {
        askerJid: rahul,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      marker,
    );
    expect(asOrganiser.some((r) => r.body.includes(marker))).toBe(false);

    const asParticipant = await searchArchive(
      handle.db,
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      { kind: "dm", peerJid: priya },
      marker,
    );
    expect(asParticipant.some((r) => r.body.includes(marker))).toBe(true);
  });

  it("hides a group message from someone who is not in that group", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: groupChatId,
      isGroup: true,
      senderJid: priya,
      body: `group only ${marker}`,
    });

    const outsider = await searchArchive(
      handle.db,
      { askerJid: rahul, groupJids: new Set(), roleTierIds: new Set() },
      dmTurn,
      marker,
    );
    expect(outsider.some((r) => r.body.includes(marker))).toBe(false);
  });
});

describe("searchArchive — full-text matching (live)", () => {
  it("matches on message body content", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: groupChatId,
      isGroup: true,
      senderJid: rahul,
      body: `distinctivekeyword${marker} appears here`,
    });

    const results = await searchArchive(
      handle.db,
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      `distinctivekeyword${marker}`,
    );
    expect(results.length).toBeGreaterThan(0);
  });

  it("matches on an attachment's file name, not just the message body", async () => {
    // No hyphens — a realistic filename token, and deliberately distinct
    // from testing Postgres's separate (and separately real) hyphen-
    // tokenization behavior, which isn't what this test is about.
    const marker = randomUUID().replace(/-/g, "");
    const messageId = await insertMessage({
      chatId: groupChatId,
      isGroup: true,
      senderJid: rahul,
      body: "",
    });
    await handle.db.insert(attachments).values({
      messageId,
      r2Key: `test/${messageId}`,
      kind: "document",
      mimeType: "application/pdf",
      fileName: `eventposter${marker}.pdf`,
      status: "stored",
    });

    const results = await searchArchive(
      handle.db,
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      `eventposter${marker}`,
    );
    expect(
      results.some(
        (r) => r.attachment?.fileName === `eventposter${marker}.pdf`,
      ),
    ).toBe(true);
  });

  it("degrades to a plain recency read on blank query text, rather than throwing", async () => {
    const results = await searchArchive(
      handle.db,
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      "   ",
    );
    expect(Array.isArray(results)).toBe(true);
  });
});

/**
 * Archive **grants**, which had no coverage in this file at all — not one
 * `insertGrant`. `archive/repository.ts` splices two fragments into its
 * visibility clause and only one of them was exercised anywhere in the repo (a
 * person-subject grant, in `scope/grants.live.test.ts`); `grantedIntoGroup` for
 * the `message` resource kind was tested by nothing.
 *
 * That is the room half of archive search, on a branch where a hand-written
 * `= ANY(${array})` once rendered `ANY(())` and took down every recall query. An
 * untested visibility predicate is exactly the shape of defect this project keeps
 * finding late.
 *
 * Ordered best case to worst deliberately: base scope, then each grant subject
 * kind, then the cases where a grant must *not* help.
 */
describe("searchArchive — grants (live)", () => {
  const sibling = "120363000000000102@g.us";
  const inGroup = (groupJid: string): TurnScope => ({
    kind: "group",
    groupJid: toJid(groupJid),
    configured: true,
  });
  function asker(overrides: Partial<ArchiveAsker> = {}): ArchiveAsker {
    return {
      askerJid: rahul,
      groupJids: new Set<Jid>(),
      roleTierIds: new Set<string>(),
      ...overrides,
    };
  }
  const idsOf = (rows: Awaited<ReturnType<typeof searchArchive>>) =>
    rows.map((r) => r.messageId);

  it("admits a message granted to a GROUP the asker is in", async () => {
    const token = `orrinvale${randomUUID().slice(0, 6)}`;
    const id = await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `venue note ${token}`,
    });
    expect(
      idsOf(
        await searchArchive(
          handle.db,
          asker({ groupJids: new Set([toJid(groupChatId)]) }),
          dmTurn,
          token,
        ),
      ),
    ).not.toContain(id);

    await insertGrant(handle.db, {
      resourceKind: "message",
      resourceId: id,
      subject: { kind: "group", groupJid: toJid(groupChatId) },
      grantedByJid: priya,
      reason: "live test",
    });

    expect(
      idsOf(
        await searchArchive(
          handle.db,
          asker({ groupJids: new Set([toJid(groupChatId)]) }),
          dmTurn,
          token,
        ),
      ),
    ).toContain(id);
  });

  it("admits a message granted to a ROLE the asker holds, and not to one they don't", async () => {
    const token = `sedgewick${randomUUID().slice(0, 6)}`;
    const id = await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `role note ${token}`,
    });
    // A real tier id — see the fixture note above on why a random uuid cannot be
    // used here.
    const tierId = roleTierId;
    if (tierId === null) throw new Error("expected a seeded role tier");
    await insertGrant(handle.db, {
      resourceKind: "message",
      resourceId: id,
      subject: { kind: "role", roleTierId: tierId },
      grantedByJid: priya,
      reason: "live test",
    });

    expect(
      idsOf(
        await searchArchive(
          handle.db,
          asker({ roleTierIds: new Set([tierId]) }),
          dmTurn,
          token,
        ),
      ),
    ).toContain(id);

    expect(
      idsOf(
        await searchArchive(
          handle.db,
          // Holding *a* tier, just not the granted one.
          asker({ roleTierIds: new Set([randomUUID()]) }),
          dmTurn,
          token,
        ),
      ),
    ).not.toContain(id);
  });

  it("still admits a grant when the asker is in NO groups", async () => {
    // The empty-set case, which is where this class of bug has actually bitten.
    // `visibilityFor` omits the group branch entirely when `groupJids` is empty,
    // and `grantedToAsker` drops its own group and role branches the same way —
    // so an asker who belongs to nothing exercises the narrowest possible
    // predicate. If any of those omissions renders as always-false, or worse as
    // a syntax error, this is the test that sees it.
    const token = `quillon${randomUUID().slice(0, 6)}`;
    const id = await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `lonely note ${token}`,
    });
    await insertGrant(handle.db, {
      resourceKind: "message",
      resourceId: id,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "live test",
    });

    expect(
      idsOf(await searchArchive(handle.db, asker(), dmTurn, token)),
    ).toEqual([id]);
  });

  it("makes a granted message speakable IN the group it was shared into", async () => {
    // `grantedIntoGroup("message", …)` — untested by anything before this.
    const token = `harrowmere${randomUUID().slice(0, 6)}`;
    const id = await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `shared into the room ${token}`,
    });
    await insertGrant(handle.db, {
      resourceKind: "message",
      resourceId: id,
      subject: { kind: "group", groupJid: toJid(groupChatId) },
      grantedByJid: priya,
      reason: "live test",
    });

    const member = asker({ groupJids: new Set([toJid(groupChatId)]) });
    // Speakable in the group it was shared into...
    expect(
      idsOf(
        await searchArchive(handle.db, member, inGroup(groupChatId), token),
      ),
    ).toContain(id);
    // ...and not in a sibling group, even to the same person.
    expect(
      idsOf(
        await searchArchive(
          handle.db,
          asker({
            groupJids: new Set([toJid(groupChatId), toJid(sibling)]),
          }),
          inGroup(sibling),
          token,
        ),
      ),
    ).not.toContain(id);
  });

  it("does NOT let a person-grant widen the room", async () => {
    // The asymmetry that matters, and the same one `memory/repository.ts` makes:
    // being allowed to know something is not permission to say it in front of
    // everyone. A person grant must pass entitlement and fail the room.
    const token = `bellwater${randomUUID().slice(0, 6)}`;
    const id = await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `for rahul only ${token}`,
    });
    await insertGrant(handle.db, {
      resourceKind: "message",
      resourceId: id,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "live test",
    });

    const member = asker({ groupJids: new Set([toJid(groupChatId)]) });
    // Readable in his own DM — entitlement passed...
    expect(
      idsOf(await searchArchive(handle.db, member, dmTurn, token)),
    ).toContain(id);
    // ...and refused in the group — the room did not widen.
    expect(
      idsOf(
        await searchArchive(handle.db, member, inGroup(groupChatId), token),
      ),
    ).not.toContain(id);
  });

  it("stops admitting a message once its grant is revoked", async () => {
    const token = `thistledown${randomUUID().slice(0, 6)}`;
    const id = await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `temporary ${token}`,
    });
    await insertGrant(handle.db, {
      resourceKind: "message",
      resourceId: id,
      subject: { kind: "person", jid: rahul },
      grantedByJid: priya,
      reason: "live test",
    });
    expect(
      idsOf(await searchArchive(handle.db, asker(), dmTurn, token)),
    ).toContain(id);

    await revokeGrantsForResource(handle.db, () => new Date(), "message", id);

    // Revocation stops future reads. It cannot un-read what someone already saw
    // (plan 0001, S13) — but it must stop this.
    expect(
      idsOf(await searchArchive(handle.db, asker(), dmTurn, token)),
    ).not.toContain(id);
  });
});
