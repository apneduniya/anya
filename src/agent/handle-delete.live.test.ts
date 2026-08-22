/**
 * Plan 0006 D8, live: the actual chain a real deletion drives — finding the
 * source message, the admin-delete guard, and reusing `forgetMemory` (grants
 * revoked, tombstone recorded) — against a real Postgres. Not meaningfully
 * testable against a mock: the point is proving the real FK-joined lookup
 * and `forgetMemory`'s own transaction behave as designed together. Run
 * manually via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  contacts,
  directoryProfiles,
  memories,
  messages,
  organizations,
  scopeGrants,
} from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import { insertGrant } from "../scope/grants.js";
import { insertMemory } from "../memory/repository.js";
import { extractMemoriesFromTurn } from "../memory/extract.js";
import { handleDeletedMessage } from "./handle-delete.js";
import { createLogger } from "../lib/logger.js";

const config = loadConfig();
let handle: DbHandle;

// Distinct fixture range from every other *.live.test.ts file (checked via
// grep across the suite) — vitest.live.config.ts runs files sequentially
// specifically because a shared hardcoded JID has caused a real collision
// here before.
const author = toJid("919876500701@s.whatsapp.net");
const groupAdmin = toJid("919876500702@s.whatsapp.net");
const thirdParty = toJid("919876500703@s.whatsapp.net");
const chatId = "120363000000000701@g.us";
const log = createLogger({ level: "silent", pretty: false });
let organizationId: string;
const ORG_SLUG = "handle-delete-live-fixture";
const classifier = () => ({
  apiKey: config.model.openaiApiKey,
  model: config.model.cheap,
});

async function seedMessage(): Promise<string> {
  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId,
      senderJid: author,
      isGroup: true,
      body: `test fixture message ${randomUUID()}`,
      kind: "text",
      sentAt: new Date(),
      providerMessageId: randomUUID(),
      sourceVendor: "test",
    })
    .returning({
      id: messages.id,
      providerMessageId: messages.providerMessageId,
    });
  if (!row?.providerMessageId) throw new Error("fixture message insert returned no row");
  return row.id;
}

async function seedSelfAuthoredMemory(sourceMessageId: string): Promise<string> {
  const row = await insertMemory(handle.db, {
    subjectJid: author,
    authoredByJid: author,
    scope: "group",
    scopeGroupJid: toJid(chatId),
    kind: "fact",
    content: `self-reported fact ${randomUUID()}`,
    sourceMessageId,
    observedAt: new Date(),
  });
  return row.id;
}

async function providerIdFor(messageId: string): Promise<string> {
  const [row] = await handle.db
    .select({ providerMessageId: messages.providerMessageId })
    .from(messages)
    .where(eq(messages.id, messageId));
  if (!row?.providerMessageId) throw new Error("fixture message has no providerMessageId");
  return row.providerMessageId;
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([{ jid: author }, { jid: groupAdmin }, { jid: thirdParty }])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Handle Delete Live Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  await handle.db.insert(directoryProfiles).values({
    organizationId,
    contactJid: thirdParty,
    displayName: "Meera",
    sourceSystem: "test",
  });
});

afterAll(async () => {
  // `scopeGrants` first — the share-revocation test leaves a (revoked, but
  // not deleted) row referencing `author` via `grantedByJid`, and `memories`
  // itself is referenced by `scopeGrants.resourceId` conceptually even
  // though there's no formal FK there; the real FK that bites is
  // `grantedByJid` → `contacts.jid`, caught for real on this suite's first
  // run, not hypothetically.
  await handle.db
    .delete(scopeGrants)
    .where(inArray(scopeGrants.grantedByJid, [author, groupAdmin]));
  await handle.db
    .delete(memories)
    .where(inArray(memories.subjectJid, [author, groupAdmin, thirdParty]));
  await handle.db.delete(messages).where(eq(messages.chatId, chatId));
  // `directory_profiles` cascades from `organizations`.
  await handle.db.delete(organizations).where(eq(organizations.id, organizationId));
  await handle.db.delete(contacts).where(eq(contacts.jid, author));
  await handle.db.delete(contacts).where(eq(contacts.jid, groupAdmin));
  await handle.db.delete(contacts).where(eq(contacts.jid, thirdParty));
  await handle.close();
});

describe("handleDeletedMessage (live)", () => {
  it("forgets a self-authored memory when its author deletes the source message", async () => {
    const messageId = await seedMessage();
    const memoryId = await seedSelfAuthoredMemory(messageId);
    const providerMessageId = await providerIdFor(messageId);

    await handleDeletedMessage(
      { db: handle.db, clock: () => new Date(), log },
      {
        chatId: toJid(chatId),
        providerMessageId,
        deletedByJid: author,
        deletedAt: new Date(),
      },
    );

    const [row] = await handle.db
      .select({
        validTo: memories.validTo,
        forgottenReason: memories.forgottenReason,
      })
      .from(memories)
      .where(eq(memories.id, memoryId));
    expect(row?.validTo).not.toBeNull();
    expect(row?.forgottenReason).toBe("source message deleted by author");
  });

  it("does not forget anything when someone other than the author deletes the message (admin-delete guard)", async () => {
    const messageId = await seedMessage();
    const memoryId = await seedSelfAuthoredMemory(messageId);
    const providerMessageId = await providerIdFor(messageId);

    await handleDeletedMessage(
      { db: handle.db, clock: () => new Date(), log },
      {
        chatId: toJid(chatId),
        providerMessageId,
        deletedByJid: groupAdmin, // not the original author
        deletedAt: new Date(),
      },
    );

    const [row] = await handle.db
      .select({ validTo: memories.validTo })
      .from(memories)
      .where(eq(memories.id, memoryId));
    expect(row?.validTo).toBeNull();
  });

  it("marks the source row retracted so it stops being quotable (plan 0007 scenario 22)", async () => {
    // Found in review: retractedAt was previously set only by Anya’s own
    // [[retract]] path, so a human’s own delete-for-everyone left a
    // withdrawn message fully addressable by resolveQuoteTarget —
    // re-surfacing exactly what WhatsApp had already removed from every
    // client.
    const messageId = await seedMessage();
    const providerMessageId = await providerIdFor(messageId);

    await handleDeletedMessage(
      { db: handle.db, clock: () => new Date(), log },
      {
        chatId: toJid(chatId),
        providerMessageId,
        deletedByJid: author,
        deletedAt: new Date(),
      },
    );

    const [row] = await handle.db
      .select({ retractedAt: messages.retractedAt, retractedReason: messages.retractedReason })
      .from(messages)
      .where(eq(messages.id, messageId));
    expect(row?.retractedAt).not.toBeNull();
    expect(row?.retractedReason).toBe("deleted for everyone by the author");
  });

  it("does not retract a message an admin deleted that was not their own", async () => {
    // The same admin-delete guard the memory-forgetting path already relies
    // on, reused for retraction rather than re-derived: an admin cleaning up
    // someone else’s message must never be read as that person
    // withdrawing their own words.
    const messageId = await seedMessage();
    const providerMessageId = await providerIdFor(messageId);

    await handleDeletedMessage(
      { db: handle.db, clock: () => new Date(), log },
      {
        chatId: toJid(chatId),
        providerMessageId,
        deletedByJid: groupAdmin,
        deletedAt: new Date(),
      },
    );

    const [row] = await handle.db
      .select({ retractedAt: messages.retractedAt })
      .from(messages)
      .where(eq(messages.id, messageId));
    expect(row?.retractedAt).toBeNull();
  });

  it("revokes an active share along with the tombstone — the fact stops being shown, not just the base row", async () => {
    const messageId = await seedMessage();
    const memoryId = await seedSelfAuthoredMemory(messageId);
    const providerMessageId = await providerIdFor(messageId);

    const { created } = await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: memoryId,
      subject: { kind: "person", jid: groupAdmin },
      grantedByJid: author,
      reason: "test: shared before deletion",
    });
    expect(created).toBe(true);

    await handleDeletedMessage(
      { db: handle.db, clock: () => new Date(), log },
      {
        chatId: toJid(chatId),
        providerMessageId,
        deletedByJid: author,
        deletedAt: new Date(),
      },
    );

    const [grant] = await handle.db
      .select({ revokedAt: scopeGrants.revokedAt })
      .from(scopeGrants)
      .where(eq(scopeGrants.resourceId, memoryId));
    expect(grant?.revokedAt).not.toBeNull();
  });

  it("is idempotent — a redelivered delete event for an already-forgotten row does nothing further", async () => {
    const messageId = await seedMessage();
    const memoryId = await seedSelfAuthoredMemory(messageId);
    const providerMessageId = await providerIdFor(messageId);
    const deps = { db: handle.db, clock: () => new Date(), log };
    const event = {
      chatId: toJid(chatId),
      providerMessageId,
      deletedByJid: author,
      deletedAt: new Date(),
    };

    await handleDeletedMessage(deps, event);
    const [firstPass] = await handle.db
      .select({ forgottenReason: memories.forgottenReason })
      .from(memories)
      .where(eq(memories.id, memoryId));
    expect(firstPass?.forgottenReason).toBe("source message deleted by author");

    await expect(handleDeletedMessage(deps, event)).resolves.not.toThrow();
    const [secondPass] = await handle.db
      .select({ forgottenReason: memories.forgottenReason })
      .from(memories)
      .where(eq(memories.id, memoryId));
    expect(secondPass?.forgottenReason).toBe("source message deleted by author");
  });

  it("does nothing for a delete of a message this deployment never recorded", async () => {
    await expect(
      handleDeletedMessage(
        { db: handle.db, clock: () => new Date(), log },
        {
          chatId: toJid(chatId),
          providerMessageId: randomUUID(),
          deletedByJid: author,
          deletedAt: new Date(),
        },
      ),
    ).resolves.not.toThrow();
  });
});

describe("D4 + D8 integration: one message, two subjects, one deletion (live)", () => {
  it("forgets only the self-authored row when a message produces both a self-report and a third-party claim, then its author deletes it", async () => {
    const messageId = await seedMessage();
    const providerMessageId = await providerIdFor(messageId);

    // A real Haiku call, real roster resolution — the exact scenario plan
    // 0006's Phase 6 flags as having no natural single-phase coverage: one
    // source message producing rows with two different `subjectJid`s.
    await extractMemoriesFromTurn(
      handle.db,
      classifier(),
      { log, embedder: null },
      {
        senderJid: author,
        isGroup: true,
        chatId: toJid(chatId),
        sourceMessageId: messageId,
        messageText: "I'm handling registration this year, and Meera is running the AV setup",
        observedAt: new Date(),
        turn: { kind: "group", groupJid: toJid(chatId), configured: true },
        organizationId,
      },
    );

    const rows = await handle.db
      .select({ id: memories.id, subjectJid: memories.subjectJid })
      .from(memories)
      .where(eq(memories.sourceMessageId, messageId));

    const selfRow = rows.find((r) => r.subjectJid === author);
    const thirdPartyRow = rows.find((r) => r.subjectJid === thirdParty);
    if (!selfRow || !thirdPartyRow) {
      throw new Error("expected both a self-authored and a third-party row");
    }

    await handleDeletedMessage(
      { db: handle.db, clock: () => new Date(), log },
      {
        chatId: toJid(chatId),
        providerMessageId,
        deletedByJid: author,
        deletedAt: new Date(),
      },
    );

    const [selfAfter] = await handle.db
      .select({
        validTo: memories.validTo,
        forgottenReason: memories.forgottenReason,
      })
      .from(memories)
      .where(eq(memories.id, selfRow.id));
    expect(selfAfter?.validTo).not.toBeNull();
    expect(selfAfter?.forgottenReason).toBe("source message deleted by author");

    const [thirdPartyAfter] = await handle.db
      .select({
        validTo: memories.validTo,
        forgottenReason: memories.forgottenReason,
      })
      .from(memories)
      .where(eq(memories.id, thirdPartyRow.id));
    expect(thirdPartyAfter?.validTo).toBeNull();
    expect(thirdPartyAfter?.forgottenReason).toBeNull();
  });
});
