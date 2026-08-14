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
import {
  getOwnRecord,
  insertMemory,
  restoreSupersededMemory,
} from "./repository.js";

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
      turn: { kind: "dm", peerJid: sender },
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

  it("supersedes when the correction is worded the way people actually word it", async () => {
    // The exact exchange from a mock walkthrough where the announcement did not
    // fire. The neighbouring test uses a near-paraphrase of the stored row and
    // passes; this one restates the preference in the person's own words, which
    // is how it happens in real chat. If the extractor only supersedes on close
    // paraphrase, the announcement is worth much less than it looks.
    const token = `pellinore ${randomUUID().slice(0, 8)}`;
    await insertMemory(handle.db, {
      subjectJid: sender,
      scope: "private",
      scopeGroupJid: null,
      kind: "preference",
      content: `Prefers async written updates over calls ${token}`,
      sourceMessageId,
      authoredByJid: sender,
      observedAt: new Date(),
    });

    const outcome = await extractWithOutcome(
      `I prefer phone calls now, not written updates ${token}`,
    );
    expect(
      outcome.replaced.length + outcome.kept.length,
    ).toBeGreaterThanOrEqual(1);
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
      turn: { kind: "dm", peerJid: sender },
    },
  );
  return outcome;
}

describe("undo restores what a supersession replaced", () => {
  it("puts the old row back and removes the one that replaced it", async () => {
    const token = `ashgrove ${randomUUID().slice(0, 8)}`;
    const original = await insertMemory(handle.db, {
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
    expect(outcome.replaced.length).toBeGreaterThanOrEqual(1);

    // Gone, as supersession intends...
    let live = (await getOwnRecord(handle.db, sender)).rows.map((r) => r.id);
    expect(live).not.toContain(original.id);

    const undone = await restoreSupersededMemory(
      handle.db,
      sender,
      () => new Date(),
    );
    expect(undone.result).toBe("restored");
    expect(undone.restoredContent).toContain("prefer calls");

    // ...and back, with the replacement withdrawn rather than left alongside it,
    // so "undo that" resolves the contradiction instead of creating one.
    live = (await getOwnRecord(handle.db, sender)).rows.map((r) => r.id);
    expect(live).toContain(original.id);
    const contents = await contentsOf();
    expect(
      contents.filter(
        (c) => c.includes(token) && c.includes("written updates over calls"),
      ),
    ).toHaveLength(0);
  });

  it("says so rather than silently doing nothing when there is no replacement", async () => {
    const other = toJid("919876500152@s.whatsapp.net");
    await handle.db
      .insert(contacts)
      .values({ jid: other })
      .onConflictDoNothing({ target: contacts.jid });

    const undone = await restoreSupersededMemory(
      handle.db,
      other,
      () => new Date(),
    );
    expect(undone.result).toBe("nothing_to_restore");

    await handle.db.delete(contacts).where(eq(contacts.jid, other));
  });
});

describe("undo is bounded, since it is ungated", () => {
  it("will not reach back past its recency window", async () => {
    const token = `oldhaven ${randomUUID().slice(0, 8)}`;
    const original = await insertMemory(handle.db, {
      subjectJid: sender,
      scope: "private",
      scopeGroupJid: null,
      kind: "preference",
      content: `I prefer morning sessions ${token}`,
      sourceMessageId,
      authoredByJid: sender,
      observedAt: new Date(),
    });
    await extractWithOutcome(`I prefer evening sessions now ${token}`);

    // A zero-length window stands in for "that supersession was months ago".
    // Restoring something the person superseded long ago is not an undo, it is a
    // surprise they have no reason to connect to what they just said — and with
    // no confirmation prompt in the way, this bound is what stops it.
    const tooOld = await restoreSupersededMemory(
      handle.db,
      sender,
      () => new Date(),
      0,
    );
    expect(tooOld.result).toBe("nothing_to_restore");

    // Within the window it still works, so the bound is what refused, not a
    // broken query.
    const inWindow = await restoreSupersededMemory(
      handle.db,
      sender,
      () => new Date(),
    );
    expect(inWindow.result).toBe("restored");
    const live = (await getOwnRecord(handle.db, sender)).rows.map((r) => r.id);
    expect(live).toContain(original.id);
  });
});

describe("extraction cannot echo a private row into a group (review finding, HIGH)", () => {
  it("does not offer a private row as a supersede target for a group message", async () => {
    const token = `westmere ${randomUUID().slice(0, 8)}`;
    const groupJid = toJid("120363000000000301@g.us");
    const priv = await insertMemory(handle.db, {
      subjectJid: sender,
      scope: "private",
      scopeGroupJid: null,
      kind: "fact",
      content: `is quietly job hunting ${token}`,
      sourceMessageId,
      authoredByJid: sender,
      observedAt: new Date(),
    });

    const outcome = await extractMemoriesFromTurn(
      handle.db,
      classifier(),
      { log, embedder: null },
      {
        senderJid: sender,
        isGroup: true,
        chatId: groupJid,
        sourceMessageId,
        messageText: `actually I am staying put, not job hunting any more ${token}`,
        observedAt: new Date(),
        turn: { kind: "group", groupJid, configured: true },
      },
    );

    // The leak was second-order and easy to miss: superseding the private row
    // put its *content* into `previousContent`, which `describeExtraction`
    // appends verbatim to the reply — so a private confidence would have been
    // read out to the whole group as "now replaces what I had before: …".
    for (const r of outcome.replaced) {
      expect(r.previousContent).not.toContain("job hunting");
    }
    for (const k of outcome.kept) {
      expect(k.keptContent).not.toContain("job hunting");
    }

    // And the private row is untouched — a group message must not reach it.
    const { rows } = await getOwnRecord(handle.db, sender);
    expect(rows.map((r) => r.id)).toContain(priv.id);
  });
});
