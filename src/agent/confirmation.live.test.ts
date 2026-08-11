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
 * look at ALL of a contact's rows (ordered by recency), so two tests
 * sharing a JID would silently see each other's leftover state instead of
 * being isolated.
 */
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { contacts, pendingConfirmations } from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import {
  createPendingConfirmation,
  loadApprovedConfirmation,
  loadOpenConfirmation,
  resolveConfirmation,
  CONFIRMATION_WINDOW_MS,
} from "./confirmation.js";

const config = loadConfig();
let handle: DbHandle;

const jids = {
  opensRow: toJid("919876500021@s.whatsapp.net"),
  supersede: toJid("919876500022@s.whatsapp.net"),
  approveVisible: toJid("919876500023@s.whatsapp.net"),
  consumeOnce: toJid("919876500024@s.whatsapp.net"),
  approvedExpires: toJid("919876500025@s.whatsapp.net"),
  openExpires: toJid("919876500026@s.whatsapp.net"),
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
      toolName: "API-post-page",
      description: "create a task called Test",
      inputSnapshot: { title: "Test" },
    });

    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.opensRow,
    );
    expect(open?.toolName).toBe("API-post-page");
    expect(open?.description).toBe("create a task called Test");
  });

  it("a new pending confirmation supersedes (expires) a still-open prior one for the same contact", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.supersede,
      toolName: "API-post-page",
      description: "first attempt",
      inputSnapshot: {},
    });
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.supersede,
      toolName: "API-move-page",
      description: "second attempt",
      inputSnapshot: {},
    });

    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.supersede,
    );
    expect(open?.description).toBe("second attempt");
  });

  it("resolveConfirmation('approved') makes the row visible to loadApprovedConfirmation for that exact tool only", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.approveVisible,
      toolName: "API-post-page",
      description: "approve me",
      inputSnapshot: {},
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.approveVisible,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");

    const approvedForRightTool = await loadApprovedConfirmation(
      handle.db,
      fixedClock(now),
      jids.approveVisible,
      "API-post-page",
    );
    expect(approvedForRightTool?.id).toBe(open.id);

    const approvedForWrongTool = await loadApprovedConfirmation(
      handle.db,
      fixedClock(now),
      jids.approveVisible,
      "API-move-page",
    );
    expect(approvedForWrongTool).toBeNull();
  });

  it("consuming an approval (resolveConfirmation('consumed')) means it can never be found approved again", async () => {
    const now = new Date();
    await createPendingConfirmation(handle.db, fixedClock(now), {
      contactJid: jids.consumeOnce,
      toolName: "API-post-page",
      description: "consume me",
      inputSnapshot: {},
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(now),
      jids.consumeOnce,
    );
    if (!open) throw new Error("expected an open confirmation");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "approved");
    await resolveConfirmation(handle.db, fixedClock(now), open.id, "consumed");

    const stillApproved = await loadApprovedConfirmation(
      handle.db,
      fixedClock(now),
      jids.consumeOnce,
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
      toolName: "API-post-page",
      description: "expire me",
      inputSnapshot: {},
    });
    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(createdAt),
      jids.approvedExpires,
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
      toolName: "API-post-page",
      description: "expire while open",
      inputSnapshot: {},
    });

    const open = await loadOpenConfirmation(
      handle.db,
      fixedClock(wayLater),
      jids.openExpires,
    );
    expect(open).toBeNull();
  });
});
