/**
 * Exercises the memory ledger's safety-critical property against a real
 * Postgres: recall filtered by the ASKER's role, never the subject's — get
 * this wrong and Anya becomes a gossip channel (memory.md's own words). Also
 * covers supersession, tombstoning, and the supersede-id validation guard.
 * Not meaningfully testable against a mock — the whole point is proving the
 * real SQL (`or`/`and` composition, `to_tsvector`/`plainto_tsquery`) behaves
 * as designed. Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { contacts, memories, messages } from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import type { TurnScope } from "../scope/index.js";
import type { Jid } from "../transport/types.js";
import {
  forgetMemory,
  getOwnRecord,
  idsOf,
  insertMemory,
  recallRelevantMemories,
} from "./repository.js";

const config = loadConfig();
let handle: DbHandle;

// Deliberately distinct from every other `*.live.test.ts` file's fixture
// JIDs (checked via grep across the suite) — `vitest.live.config.ts` runs
// files sequentially specifically because two files sharing a hardcoded JID
// has already caused a real collision here once (see that config's own
// comment), so this isn't a hypothetical to guard against.
const priya = toJid("919876500091@s.whatsapp.net");
const rahul = toJid("919876500092@s.whatsapp.net");
const member = toJid("919876500093@s.whatsapp.net");
const chatId = "120363000000000091@g.us";
let sourceMessageId: string;

/** Recall in the asker's own DM — the narrowest room, so `roomAllows` admits
 * everything and each assertion below is purely about entitlement. The
 * room half is covered separately at the end of this file. */
function dmTurnFor(peerJid: Jid): TurnScope {
  return { kind: "dm", peerJid };
}

async function makeCandidate(overrides: {
  subjectJid: Jid;
  scope?: "private" | "organisers" | "group" | "internal";
  scopeGroupJid?: Jid | null;
  kind?:
    | "preference"
    | "skill"
    | "commitment"
    | "fact"
    | "correction"
    | "rapport";
  content: string;
  authoredByJid?: Jid;
}) {
  const scope = overrides.scope ?? "group";
  return {
    subjectJid: overrides.subjectJid,
    scope,
    // Mirrors the database CHECK constraint so a fixture cannot express the
    // impossible state the schema rejects: a group row always carries a JID,
    // every other scope never does.
    scopeGroupJid:
      overrides.scopeGroupJid ?? (scope === "group" ? toJid(chatId) : null),
    kind: overrides.kind ?? "fact",
    content: overrides.content,
    sourceMessageId,
    authoredByJid: overrides.authoredByJid ?? overrides.subjectJid,
    observedAt: new Date(),
  } as const;
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([{ jid: priya }, { jid: rahul }, { jid: member }])
    .onConflictDoNothing({ target: contacts.jid });

  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId,
      senderJid: priya,
      isGroup: true,
      body: "test fixture message for memory.live.test",
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  sourceMessageId = row.id;
});

afterAll(async () => {
  // `memories` rows must go first — they FK-reference both `messages`
  // (`sourceMessageId`) and `contacts` (`subjectJid`/`authoredByJid`), so
  // deleting either parent first violates the FK constraint. Caught for
  // real, not hypothetically: the first run of this suite errored here
  // before this fix, leaving a `messages` row Postgres refused to delete.
  await handle.db
    .delete(memories)
    .where(inArray(memories.subjectJid, [priya, rahul, member]));
  await handle.db.delete(messages).where(eq(messages.chatId, chatId));
  await handle.db.delete(contacts).where(eq(contacts.jid, priya));
  await handle.db.delete(contacts).where(eq(contacts.jid, rahul));
  await handle.db.delete(contacts).where(eq(contacts.jid, member));
  await handle.close();
});

describe("insertMemory + supersession (live)", () => {
  it("inserts a row retrievable via getOwnRecord", async () => {
    const candidate = await makeCandidate({
      subjectJid: priya,
      content: `prefers tea ${randomUUID()}`,
    });
    const row = await insertMemory(handle.db, candidate);
    const { rows: own } = await getOwnRecord(handle.db, priya);
    expect(own.map((r) => r.id)).toContain(row.id);
  });

  it("supersedes the named prior row, which then drops out of getOwnRecord", async () => {
    const first = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        kind: "preference",
        content: `likes async updates ${randomUUID()}`,
      }),
    );
    const { rows: before } = await getOwnRecord(handle.db, priya);
    expect(before.map((r) => r.id)).toContain(first.id);

    const second = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        kind: "preference",
        content: `actually prefers calls now ${randomUUID()}`,
      }),
      { id: first.id, allowedSupersedeIds: new Set([first.id]) },
    );

    const { rows: after } = await getOwnRecord(handle.db, priya);
    expect(after.map((r) => r.id)).toContain(second.id);
    expect(after.map((r) => r.id)).not.toContain(first.id);
  });

  it("refuses to supersede an id that wasn't in the allowed set", async () => {
    const real = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        content: `real row ${randomUUID()}`,
      }),
    );
    await expect(
      insertMemory(
        handle.db,
        await makeCandidate({
          subjectJid: priya,
          content: `attempted supersede ${randomUUID()}`,
        }),
        { id: real.id, allowedSupersedeIds: new Set(["not-actually-allowed"]) },
      ),
    ).rejects.toThrow(/refusing to supersede/);

    // The real row must still be untouched — the throw must happen before
    // any write, not partway through.
    const { rows: own } = await getOwnRecord(handle.db, priya);
    const stillValid = own.find((r) => r.id === real.id);
    expect(stillValid?.validTo).toBeNull();
  });
});

describe("recallRelevantMemories — asker-role filtering (live)", () => {
  it("shows a group-scope memory to any asker, subject or not", async () => {
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        scope: "group",
        scopeGroupJid: toJid(chatId),
        content: `group fact ${randomUUID()} about the venue`,
      }),
    );
    const rows = await recallRelevantMemories(
      handle.db,
      {
        askerJid: rahul,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(rahul),
      "venue",
    );
    expect(idsOf(rows.rows).has(row.id)).toBe(true);
  });

  it("hides an organisers-scope memory from a non-organiser who isn't the subject", async () => {
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        scope: "organisers",
        scopeGroupJid: null,
        content: `organiser-only fact ${randomUUID()} about budgets`,
      }),
    );
    const rows = await recallRelevantMemories(
      handle.db,
      {
        askerJid: rahul,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(rahul),
      "budgets",
    );
    expect(idsOf(rows.rows).has(row.id)).toBe(false);
  });

  it("shows an organisers-scope memory to an asker who holds the organiser role", async () => {
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        scope: "organisers",
        scopeGroupJid: null,
        content: `organiser-visible fact ${randomUUID()} about scheduling`,
      }),
    );
    const rows = await recallRelevantMemories(
      handle.db,
      {
        askerJid: rahul,
        isOrganiser: true,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(rahul),
      "scheduling",
    );
    expect(idsOf(rows.rows).has(row.id)).toBe(true);
  });

  // Retitled and extended 2026-08-12 (plan 0001 §6 Q1): the organiser
  // carve-out this name implied never matched `memory.md`'s own scope table
  // ("private: the subject, and Anya"), and the code that granted it is gone.
  it("hides a private-scope memory from everyone but the subject, organiser included", async () => {
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        scope: "private",
        scopeGroupJid: null,
        content: `private fact ${randomUUID()} about allergies`,
      }),
    );
    const asOther = await recallRelevantMemories(
      handle.db,
      {
        askerJid: rahul,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(rahul),
      "allergies",
    );
    expect(idsOf(asOther.rows).has(row.id)).toBe(false);

    const asSelf = await recallRelevantMemories(
      handle.db,
      {
        askerJid: priya,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(priya),
      "allergies",
    );
    expect(idsOf(asSelf.rows).has(row.id)).toBe(true);

    const asOrganiser = await recallRelevantMemories(
      handle.db,
      {
        askerJid: rahul,
        isOrganiser: true,
        hasRapportCapability: true,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(rahul),
      "allergies",
    );
    expect(idsOf(asOrganiser.rows).has(row.id)).toBe(false);
  });

  it("keeps a group memory out of a different group's room", async () => {
    const marker = randomUUID();
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        scope: "group",
        scopeGroupJid: toJid(chatId),
        content: `venue detail ${marker}`,
      }),
    );
    const otherGroup = toJid("120363000000000199@g.us");

    // Entitled (a member of both groups) but standing in the wrong room.
    const elsewhere = await recallRelevantMemories(
      handle.db,
      {
        askerJid: priya,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId), otherGroup]),
        roleTierIds: new Set(),
      },
      { kind: "group", groupJid: otherGroup, configured: true },
      marker,
    );
    expect(idsOf(elsewhere.rows).has(row.id)).toBe(false);
    expect(elsewhere.roomBlockedCount).toBe(0);

    // And in its own room it surfaces normally.
    const here = await recallRelevantMemories(
      handle.db,
      {
        askerJid: priya,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId), otherGroup]),
        roleTierIds: new Set(),
      },
      { kind: "group", groupJid: toJid(chatId), configured: true },
      marker,
    );
    expect(idsOf(here.rows).has(row.id)).toBe(true);
  });

  it("counts, but never returns, a private memory while its owner is in a group", async () => {
    const marker = randomUUID();
    await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        scope: "private",
        scopeGroupJid: null,
        content: `dietary note ${marker}`,
      }),
    );

    const inGroup = await recallRelevantMemories(
      handle.db,
      {
        askerJid: priya,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      { kind: "group", groupJid: toJid(chatId), configured: true },
      marker,
    );
    expect(inGroup.rows).toHaveLength(0);
    expect(inGroup.roomBlockedCount).toBeGreaterThan(0);
  });

  it("never surfaces an internal-scope memory to anyone via recall", async () => {
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        scope: "internal",
        scopeGroupJid: null,
        content: `internal note ${randomUUID()} about message volume`,
      }),
    );
    const asSubject = await recallRelevantMemories(
      handle.db,
      {
        askerJid: priya,
        isOrganiser: true,
        hasRapportCapability: true,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(priya),
      "message volume",
    );
    expect(idsOf(asSubject.rows).has(row.id)).toBe(false);
  });

  it("hides a rapport-kind memory from an asker without the capability, unless they are the subject", async () => {
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        scope: "group",
        scopeGroupJid: toJid(chatId),
        kind: "rapport",
        content: `rapport note ${randomUUID()} about communication style`,
      }),
    );
    const asOther = await recallRelevantMemories(
      handle.db,
      {
        askerJid: member,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(member),
      "communication style",
    );
    expect(idsOf(asOther.rows).has(row.id)).toBe(false);

    const asCapable = await recallRelevantMemories(
      handle.db,
      {
        askerJid: member,
        isOrganiser: false,
        hasRapportCapability: true,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(member),
      "communication style",
    );
    expect(idsOf(asCapable.rows).has(row.id)).toBe(true);

    const asSelf = await recallRelevantMemories(
      handle.db,
      {
        askerJid: priya,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(priya),
      "communication style",
    );
    expect(idsOf(asSelf.rows).has(row.id)).toBe(true);
  });

  it("ranks a content-matching row via full-text search", async () => {
    const marker = randomUUID();
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        scope: "group",
        scopeGroupJid: toJid(chatId),
        content: `distinctivekeyword${marker} appears here`,
      }),
    );
    const rows = await recallRelevantMemories(
      handle.db,
      {
        askerJid: rahul,
        isOrganiser: false,
        hasRapportCapability: false,
        groupJids: new Set([toJid(chatId)]),
        roleTierIds: new Set(),
      },
      dmTurnFor(rahul),
      `distinctivekeyword${marker}`,
    );
    expect(idsOf(rows.rows).has(row.id)).toBe(true);
  });
});

describe("getOwnRecord excludes internal scope (live)", () => {
  it("does not include an internal-scope row even for the subject themselves", async () => {
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: rahul,
        scope: "internal",
        scopeGroupJid: null,
        content: `internal ${randomUUID()}`,
      }),
    );
    const { rows: own } = await getOwnRecord(handle.db, rahul);
    expect(own.map((r) => r.id)).not.toContain(row.id);
  });
});

describe("forgetMemory is subject-scoped (live)", () => {
  it("tombstones the caller's own row", async () => {
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: member,
        content: `forget me ${randomUUID()}`,
      }),
    );
    const result = await forgetMemory(
      handle.db,
      member,
      row.id,
      "test cleanup",
      new Date(),
    );
    expect(result.result).toBe("forgotten");
    expect(result.grantsRevoked).toBe(0);
    const { rows: own } = await getOwnRecord(handle.db, member);
    expect(own.map((r) => r.id)).not.toContain(row.id);
  });

  it("refuses to tombstone a row belonging to someone else", async () => {
    const row = await insertMemory(
      handle.db,
      await makeCandidate({
        subjectJid: priya,
        content: `not yours ${randomUUID()}`,
      }),
    );
    const result = await forgetMemory(
      handle.db,
      rahul,
      row.id,
      "attempted by the wrong person",
      new Date(),
    );
    expect(result.result).toBe("not_found_or_not_yours");
    const { rows: own } = await getOwnRecord(handle.db, priya);
    const stillThere = own.find((r) => r.id === row.id);
    expect(stillThere?.validTo).toBeNull();
  });
});
