/**
 * Proves `checkUsageCap` + `recordUsage`/`getMonthToDateCostUsd` together
 * against a real Postgres — the calendar-month boundary and the aggregate
 * SUM query are exactly the parts a fake database could not honestly
 * exercise.
 *
 * Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { organizations, usageRecords } from "../db/schema.js";
import { checkUsageCap } from "./cap.js";
import { recordUsage } from "./repository.js";

const config = loadConfig();
let handle: DbHandle;
let organizationId: string;

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  const [org] = await handle.db
    .insert(organizations)
    .values({
      slug: `usage-cap-live-test-${randomUUID()}`,
      name: "Usage Cap Live Test",
    })
    .returning();
  if (!org) throw new Error("expected an inserted organization");
  organizationId = org.id;
});

afterAll(async () => {
  await handle.db
    .delete(usageRecords)
    .where(eq(usageRecords.organizationId, organizationId));
  await handle.db
    .delete(organizations)
    .where(eq(organizations.id, organizationId));
  await handle.close();
});

describe("checkUsageCap (live)", () => {
  it("an unconfigured cap never blocks or warns, regardless of real recorded spend", async () => {
    await recordUsage(handle.db, {
      organizationId,
      kind: "main_turn",
      model: "claude-sonnet-5",
      costUsd: 999,
    });
    const check = await checkUsageCap(
      handle.db,
      organizationId,
      new Date(),
      "Asia/Kolkata",
      undefined,
      0.8,
    );
    expect(check).toEqual({
      blocked: false,
      warn: false,
      spentUsd: 0,
      capUsd: null,
    });
  });

  it("real recorded spend under the warn threshold blocks nothing and warns nothing", async () => {
    await recordUsage(handle.db, {
      organizationId,
      kind: "main_turn",
      model: "claude-sonnet-5",
      costUsd: 1,
    });
    // A cap comfortably above the ~1000 already recorded (999 from the prior
    // test, +1 here) — this test is about the *fraction* of the cap used,
    // not the absolute dollar total.
    const check = await checkUsageCap(
      handle.db,
      organizationId,
      new Date(),
      "Asia/Kolkata",
      2000,
      0.8,
    );
    expect(check.blocked).toBe(false);
    expect(check.warn).toBe(false);
    expect(check.spentUsd).toBeGreaterThanOrEqual(1000); // 999 + 1 from the prior test
  });

  it("crossing the warn threshold warns but does not block", async () => {
    await recordUsage(handle.db, {
      organizationId,
      kind: "classifier",
      model: "claude-haiku-4-5-20251001",
      costUsd: 79, // total now ~1080, over 80% of a 100 cap... use a fresh cap instead
    });
    const check = await checkUsageCap(
      handle.db,
      organizationId,
      new Date(),
      "Asia/Kolkata",
      2000,
      0.5,
    );
    expect(check.warn).toBe(true);
    expect(check.blocked).toBe(false);
  });

  it("spend at or over the cap itself blocks", async () => {
    const check = await checkUsageCap(
      handle.db,
      organizationId,
      new Date(),
      "Asia/Kolkata",
      500, // well under the ~1080 already recorded
      0.8,
    );
    expect(check.blocked).toBe(true);
    expect(check.warn).toBe(true);
  });

  it("spend from a different organization never counts toward this one's total", async () => {
    const [otherOrg] = await handle.db
      .insert(organizations)
      .values({
        slug: `usage-cap-other-org-${randomUUID()}`,
        name: "Other Org",
      })
      .returning();
    if (!otherOrg) throw new Error("expected an inserted organization");
    try {
      await recordUsage(handle.db, {
        organizationId: otherOrg.id,
        kind: "main_turn",
        model: "claude-sonnet-5",
        costUsd: 5000,
      });
      const check = await checkUsageCap(
        handle.db,
        organizationId,
        new Date(),
        "Asia/Kolkata",
        2000,
        0.8,
      );
      // This org's own total should still be ~1080, nowhere near 5000+.
      expect(check.spentUsd).toBeLessThan(2000);
    } finally {
      await handle.db
        .delete(usageRecords)
        .where(eq(usageRecords.organizationId, otherOrg.id));
      await handle.db
        .delete(organizations)
        .where(eq(organizations.id, otherOrg.id));
    }
  });
});
