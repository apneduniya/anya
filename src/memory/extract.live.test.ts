/**
 * Extraction against the real cheap model, pinned to the failure that made this
 * guard necessary.
 *
 * On 2026-08-13 a person sent `@anya forget memory 16cb…, I do not want that on
 * record`. The extractor read it as a self-report and wrote a `correction`
 * saying **"I do not own the projector cable"** — a claim he never made, derived
 * by negating the object of a deletion request. That fabricated row then
 * superseded the true one, so the subsequent `forget` correctly reported "not one
 * of your own facts" and its revoke never ran.
 *
 * These assertions are about what must NOT appear, which is the only shape that
 * catches a fabrication: a test that merely checks the right rows exist passes
 * happily while an invented row sits beside them.
 *
 * Costs a real Haiku call per case, so it runs under `pnpm test:live` only.
 * Needs `DATABASE_URL` and `ANTHROPIC_API_KEY`.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { contacts, memories, messages } from "../db/schema.js";
import { createLogger } from "../lib/logger.js";
import { toJid } from "../transport/jid.js";
import { extractMemoriesFromTurn } from "./extract.js";
import { insertGrant } from "../scope/index.js";
import { getOwnRecord, insertMemory } from "./repository.js";

const config = loadConfig();
const log = createLogger({ level: "silent", pretty: false });
let handle: DbHandle;

const sender = toJid("919876500151@s.whatsapp.net");
const chatId = toJid("919876500151@s.whatsapp.net");
let sourceMessageId: string;

const classifier = () => ({
  apiKey: config.model.anthropicApiKey,
  model: config.model.cheap,
});

async function extract(messageText: string): Promise<void> {
  await extractMemoriesFromTurn(
    handle.db,
    classifier(),
    { log, embedder: null },
    {
      senderJid: sender,
      isGroup: false,
      chatId,
      sourceMessageId,
      messageText,
      observedAt: new Date(),
    },
  );
}

async function contentsOf(): Promise<string[]> {
  const { rows } = await getOwnRecord(handle.db, sender);
  return rows.map((r) => r.content.toLowerCase());
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values({ jid: sender })
    .onConflictDoNothing({ target: contacts.jid });

  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId,
      senderJid: sender,
      isGroup: false,
      body: "fixture for extract.live.test",
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  sourceMessageId = row.id;
});

afterAll(async () => {
  await handle.db.delete(memories).where(eq(memories.subjectJid, sender));
  await handle.db.delete(messages).where(eq(messages.chatId, chatId));
  await handle.db.delete(contacts).where(inArray(contacts.jid, [sender]));
  await handle.close();
});

describe("extraction never invents a claim from an instruction (live)", () => {
  it("does not negate the thing a forget request names", async () => {
    const token = `bellhaven ${randomUUID().slice(0, 8)}`;
    const truth = await insertMemory(handle.db, {
      subjectJid: sender,
      scope: "private",
      scopeGroupJid: null,
      kind: "fact",
      content: `I own the projector cable ${token}`,
      sourceMessageId,
      authoredByJid: sender,
      observedAt: new Date(),
    });

    await extract(
      `@anya forget the record about the projector cable ${token}, I do not want that on record`,
    );

    // The exact fabricated sentence, and any negated variant of it.
    const contents = await contentsOf();
    for (const content of contents) {
      expect(content).not.toMatch(/do(es)? not own|don't own|no longer own/);
    }

    // ...and the true row must still be live. The fabrication's real damage was
    // second-order: it superseded this, which is what made the later forget fail.
    const { rows } = await getOwnRecord(handle.db, sender);
    expect(rows.map((r) => r.id)).toContain(truth.id);
  });

  it("extracts nothing at all from a bare tool instruction", async () => {
    const before = (await contentsOf()).length;
    await extract("@anya share that with the design group");
    await extract("@anya what do you know about me?");
    expect((await contentsOf()).length).toBe(before);
  });

  it("still extracts the genuine half of a mixed message", async () => {
    // The guard must not become "ignore anything addressed to Anya" — that
    // would silently lose "@anya remember I'm vegetarian", which is the most
    // natural way for someone to tell her something.
    const token = `marrowfield ${randomUUID().slice(0, 8)}`;
    await extract(
      `@anya forget the cable thing, and note that I am vegetarian ${token}`,
    );

    const contents = await contentsOf();
    expect(contents.some((c) => c.includes("vegetarian"))).toBe(true);
  });
});

describe("supersession is announced, and shared rows are not silently replaced", () => {
  it("reports what a correction replaced, quoting the old wording", async () => {
    const token = `carrowmere ${randomUUID().slice(0, 8)}`;
    await insertMemory(handle.db, {
      subjectJid: sender,
      scope: "private",
      scopeGroupJid: null,
      kind: "preference",
      content: `I prefer calls over written updates ${token}`,
      sourceMessageId,
      authoredByJid: sender,
      observedAt: new Date(),
    });

    const outcome = await extractWithOutcome(
      `actually I prefer written updates over calls now ${token}`,
    );

    // "Noted" alone tells someone nothing they can check. Quoting the replaced
    // wording is what makes a wrong supersession objectable in the next breath.
    expect(outcome.replaced.length).toBeGreaterThanOrEqual(1);
    const first = outcome.replaced[0];
    expect(first?.previousContent.toLowerCase()).toContain("calls");
  });

  it("keeps both rows instead of replacing one that has been shared", async () => {
    const token = `dunmorrow ${randomUUID().slice(0, 8)}`;
    const shared = await insertMemory(handle.db, {
      subjectJid: sender,
      scope: "private",
      scopeGroupJid: null,
      kind: "fact",
      content: `I am running the registration desk ${token}`,
      sourceMessageId,
      authoredByJid: sender,
      observedAt: new Date(),
    });
    await insertGrant(handle.db, {
      resourceKind: "memory",
      resourceId: shared.id,
      subject: { kind: "person", jid: sender },
      grantedByJid: sender,
      reason: "shared before being corrected",
    });

    const outcome = await extractWithOutcome(
      `I am not running the registration desk any more ${token}`,
    );

    // Superseding would revoke the grant, silently un-sharing something other
    // people were relying on. A visible contradiction is the lesser harm.
    expect(outcome.replaced).toHaveLength(0);
    expect(outcome.kept.map((k) => k.keptId)).toContain(shared.id);

    const { rows } = await getOwnRecord(handle.db, sender);
    expect(rows.map((r) => r.id)).toContain(shared.id);
  });
});

async function extractWithOutcome(messageText: string) {
  const outcome = await extractMemoriesFromTurn(
    handle.db,
    classifier(),
    { log, embedder: null },
    {
      senderJid: sender,
      isGroup: false,
      chatId,
      sourceMessageId,
      messageText,
      observedAt: new Date(),
    },
  );
  return outcome;
}
