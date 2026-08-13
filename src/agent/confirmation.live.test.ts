/**
 * Exercises the `pending_confirmations` state machine against a real
 * Postgres — the same reasoning as `directory/reconcile.live.test.ts`:
 * upsert/transaction/supersede behaviour isn't meaningfully testable against
 * a mock of drizzle's internals. Needs `DATABASE_URL` pointed at a
 * disposable test database — run manually via `pnpm test:live`, never in
 * the default `pnpm test` run.
 *
 * Each `it()` uses its own contact JID rather than sharing one across the
 * file — `loadApprovedConfirmation`/`loadOpenConfirmation` intentionally
 * look at ALL of a contact's rows in a chat (ordered by recency), so two
 * tests sharing a JID would silently see each other's leftover state instead
 * of being isolated.
 */
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { contacts, pendingConfirmations } from "../db/schema.js";
import { createLogger } from "../lib/logger.js";
import { toJid } from "../transport/jid.js";
import {
  checkPendingConfirmation,
  createPendingConfirmation,
  loadApprovedConfirmation,
  loadOpenConfirmation,
  resolveConfirmation,
  CONFIRMATION_WINDOW_MS,
} from "./confirmation.js";

const config = loadConfig();
const log = createLogger({ level: "silent", pretty: false });
let handle: DbHandle;

/** The chat a confirmation is raised in is now part of its identity. Two of
 * them, so "same person, different conversation" is expressible. */
const chats = {
  group: toJid("120363000000000777@g.us"),
  dm: toJid("919876500029@s.whatsapp.net"),
} as const;

const jids = {
  opensRow: toJid("919876500021@s.whatsapp.net"),
  supersede: toJid("919876500022@s.whatsapp.net"),
  approveVisible: toJid("919876500023@s.whatsapp.net"),
  consumeOnce: toJid("919876500024@s.whatsapp.net"),
  approvedExpires: toJid("919876500025@s.whatsapp.net"),
  openExpires: toJid("919876500026@s.whatsapp.net"),
  crossChat: toJid("919876500027@s.whatsapp.net"),
  raceResolve: toJid("919876500028@s.whatsapp.net"),
  noApiKey: toJid("919876500030@s.whatsapp.net"),
} as const;

function fixedClock(at: Date) {
  return () => at;
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values(Object.values(jids).map((jid) => ({ jid })))
    .onConflictDoNothing({ target: contacts.jid });
});

afterAll(async () => {
  // Fixture JIDs are shared numbering space with other *.live.test.ts files
  // (e.g. directory/reconcile.live.test.ts's locally-scoped jids) — cleaning
  // up what this file creates, not just closing the handle, is what keeps
  // that safe regardless of run order.
  const jidValues = Object.values(jids);
  await handle.db
    .delete(pendingConfirmations)
    .where(inArray(pendingConfirmations.contactJid, jidValues));
  await handle.db.delete(contacts).where(inArray(contacts.jid, jidValues));
  await handle.close();
});

describe("pending_confirmations state machine", () => {
  it("createPendingConfirmation opens a row that loadOpenConfirmation finds", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.opensRow,
      chatId: chats.group,
      toolName: "API-post-page",
      description: "create a task called Test",
      inputSnapshot: { title: "Test" },
    });

    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.opensRow,
      chats.group,
    );
    expect(open?.toolName).toBe("API-post-page");
    expect(open?.description).toBe("create a task called Test");
  });

  it("a new pending confirmation supersedes (expires) a still-open prior one for the same contact in the same chat", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.supersede,
      chatId: chats.group,
      toolName: "API-post-page",
      description: "first attempt",
      inputSnapshot: {},
    });
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.supersede,
      chatId: chats.group,
      toolName: "API-move-page",
      description: "second attempt",
      inputSnapshot: {},
    });

    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.supersede,
      chats.group,
    );
    expect(open?.description).toBe("second attempt");
  });

  it("resolveConfirmation('approved') makes the row visible to loadApprovedConfirmation for that exact tool only", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.approveVisible,
      chatId: chats.group,
      toolName: "API-post-page",
      description: "approve me",
      inputSnapshot: {},
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.approveVisible,
      chats.group,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");

    const approvedForRightTool = await loadApprovedConfirmation(
      handle.db,
      fixedClock(now),
      jids.approveVisible,
      chats.group,
      "API-post-page",
    );
    expect(approvedForRightTool?.id).toBe(open.id);

    const approvedForWrongTool = await loadApprovedConfirmation(
      handle.db,
      fixedClock(now),
      jids.approveVisible,
      chats.group,
      "API-move-page",
    );
    expect(approvedForWrongTool).toBeNull();
  });

  it("consuming an approval means it can never be found approved again", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.consumeOnce,
      chatId: chats.group,
      toolName: "API-post-page",
      description: "consume me",
      inputSnapshot: {},
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.consumeOnce,
      chats.group,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");

    // The guarded update reports who won. One human "yes" must unlock exactly
    // one call, and two turns for the same sender can be in flight at once —
    // so a second consume of the same row has to lose, not silently succeed.
    const firstConsume = await resolveConfirmation(
      handle.db,
      fixedClock(now),
      open.id,
      "consumed",
    );
    const secondConsume = await resolveConfirmation(
      handle.db,
      fixedClock(now),
      open.id,
      "consumed",
    );
    expect(firstConsume).toBe(true);
    expect(secondConsume).toBe(false);

    const stillApproved = await loadApprovedConfirmation(
      handle.db,
      fixedClock(now),
      jids.consumeOnce,
      chats.group,
      "API-post-page",
    );
    expect(stillApproved).toBeNull();
  });

  it("an approved row past its expiry is treated as expired, not approved", async () => {
    const createdAt = new Date();
    const wayLater = new Date(
      createdAt.getTime() + CONFIRMATION_WINDOW_MS + 60_000,
    );

    await createPendingConfirmation(handle.db, fixedClock(createdAt), {
      contactJid: jids.approvedExpires,
      chatId: chats.group,
      toolName: "API-post-page",
      description: "expire me",
      inputSnapshot: {},
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(createdAt),
      jids.approvedExpires,
      chats.group,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(
      handle.db,
      fixedClock(createdAt),
      open.id,
      "approved",
    );

    const approved = await loadApprovedConfirmation(
      handle.db,
      fixedClock(wayLater),
      jids.approvedExpires,
      chats.group,
      "API-post-page",
    );
    expect(approved).toBeNull();
  });

  it("an unresolved row past its expiry is treated as not-open (auto-resolved to expired)", async () => {
    const createdAt = new Date();
    const wayLater = new Date(
      createdAt.getTime() + CONFIRMATION_WINDOW_MS + 60_000,
    );

    await createPendingConfirmation(handle.db, fixedClock(createdAt), {
      contactJid: jids.openExpires,
      chatId: chats.group,
      toolName: "API-post-page",
      description: "expire while open",
      inputSnapshot: {},
    });

    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(wayLater),
      jids.openExpires,
      chats.group,
    );
    expect(open).toBeNull();
  });

  it("only ever resolves an open row once, so a slower classifier cannot overwrite a decision", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.raceResolve,
      chatId: chats.dm,
      toolName: "API-post-page",
      description: "decide me",
      inputSnapshot: {},
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.raceResolve,
      chats.dm,
    );
    if (!open) throw new Error("expected an open confirmation");

    // Two messages a second apart ("hmm not sure", then "yeah go ahead") put
    // two handlers in flight against the same row. Whichever writes second
    // must lose rather than silently overwrite — an "approved" landing after
    // a "declined" would unlock a write the human just refused.
    const approved = await resolveConfirmation(
      handle.db,
      fixedClock(now),
      open.id,
      "approved",
    );
    const declinedAfter = await resolveConfirmation(
      handle.db,
      fixedClock(now),
      open.id,
      "declined",
    );
    expect(approved).toBe(true);
    expect(declinedAfter).toBe(false);
  });
});

describe("confirmations are scoped to the chat they were raised in", () => {
  it("a row opened in one chat is invisible in another, and its approval cannot unlock a write there", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.crossChat,
      chatId: chats.dm,
      toolName: "API-post-page",
      description: "create a task, asked in the DM",
      inputSnapshot: {},
    });

    // Same person, different conversation. Before `chatId` existed, this
    // found the DM's row — so a passing remark in the group ("yeah go ahead,
    // anya can handle the venue post") was classified against a write the
    // person had been asked about somewhere else entirely.
    const openInGroup = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.crossChat,
      chats.group,
    );
    expect(openInGroup).toBeNull();

    const openInDm = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.crossChat,
      chats.dm,
    );
    if (!openInDm) throw new Error("expected the DM's confirmation");
    await resolveConfirmation(
      handle.db,
      fixedClock(now),
      openInDm.id,
      "approved",
    );

    // An approval given in the DM must not unlock the same tool in the group.
    const approvedInGroup = await loadApprovedConfirmation(
      handle.db,
      fixedClock(now),
      jids.crossChat,
      chats.group,
      "API-post-page",
    );
    expect(approvedInGroup).toBeNull();

    const approvedInDm = await loadApprovedConfirmation(
      handle.db,
      fixedClock(now),
      jids.crossChat,
      chats.dm,
      "API-post-page",
    );
    expect(approvedInDm?.id).toBe(openInDm.id);
  });
});

describe("checkPendingConfirmation without an API key", () => {
  it("leaves the row open and never calls the classifier", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.noApiKey,
      chatId: chats.dm,
      toolName: "API-post-page",
      description: "needs a yes",
      inputSnapshot: {},
    });

    // `claude auth login` with no ANTHROPIC_API_KEY is a supported
    // deployment, and there the classifier can only ever 401 and fail safe to
    // "unclear" — so a human's "yes" was silently discarded and the write
    // could never be approved, forever, with nothing naming the cause. The
    // point of this test is that it says so once and does not burn a doomed
    // API call per reply.
    const classification = await checkPendingConfirmation(
      handle.db,
      fixedClock(now),
      { apiKey: "", model: "unused" },
      { log },
      jids.noApiKey,
      chats.dm,
      "yes go ahead",
    );
    expect(classification).toBe("unclear");

    const stillOpen = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.noApiKey,
      chats.dm,
    );
    expect(stillOpen).not.toBeNull();
  });
});
