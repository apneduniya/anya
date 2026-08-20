/**
 * Proves `runSchedulerTick`'s core loop is genuinely trigger-kind-agnostic —
 * plan 0005 Phase 1's own stated exit criterion for the plumbing-only work
 * ("a fake/test-only trigger kind can be registered and fires correctly").
 * A fake `TickSource` here needs no database at all, which is itself the
 * point: a real future `src/rules/` source could be tested the same way,
 * independent of `automationsTickSource`'s own DB-backed live tests.
 */
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../lib/logger.js";
import {
  runSchedulerTick,
  type DueItem,
  type SchedulerTickDeps,
  type TickSource,
} from "./tick.js";

const log = createLogger({ level: "silent", pretty: false });

function baseDeps(now: Date): SchedulerTickDeps {
  return {
    db: {} as SchedulerTickDeps["db"],
    clock: () => now,
    log,
    sessionFactory: {} as SchedulerTickDeps["sessionFactory"],
    mainModel: "test-model",
    provider: "claude-cli",
    whatsapp: null,
    organizationId: "test-org",
    claudeConfigDir: null,
    chapterTimezone: "Asia/Kolkata",
    usageMonthlyCapUsd: undefined,
    usageWarnThresholdFraction: 0.8,
  };
}

function fakeSource(items: DueItem[]): TickSource {
  return { findDue: async () => items };
}

describe("runSchedulerTick — generalized core loop", () => {
  it("fires a due item from a fake source when it successfully claims", async () => {
    const fire = vi.fn().mockResolvedValue(undefined);
    const source = fakeSource([{ claim: async () => true, fire }]);

    await runSchedulerTick(baseDeps(new Date()), [source]);

    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("never fires an item that fails to claim — another tick already won it", async () => {
    const fire = vi.fn().mockResolvedValue(undefined);
    const source = fakeSource([{ claim: async () => false, fire }]);

    await runSchedulerTick(baseDeps(new Date()), [source]);

    expect(fire).not.toHaveBeenCalled();
  });

  it("polls every registered source independently, in order", async () => {
    const fireA = vi.fn().mockResolvedValue(undefined);
    const fireB = vi.fn().mockResolvedValue(undefined);
    const sourceA = fakeSource([{ claim: async () => true, fire: fireA }]);
    const sourceB = fakeSource([{ claim: async () => true, fire: fireB }]);

    await runSchedulerTick(baseDeps(new Date()), [sourceA, sourceB]);

    expect(fireA).toHaveBeenCalledTimes(1);
    expect(fireB).toHaveBeenCalledTimes(1);
  });

  it("a source with multiple due items claims and fires each independently", async () => {
    const fireWon = vi.fn().mockResolvedValue(undefined);
    const fireLost = vi.fn().mockResolvedValue(undefined);
    const fireAlsoWon = vi.fn().mockResolvedValue(undefined);
    const source = fakeSource([
      { claim: async () => true, fire: fireWon },
      { claim: async () => false, fire: fireLost }, // lost the claim race
      { claim: async () => true, fire: fireAlsoWon },
    ]);

    await runSchedulerTick(baseDeps(new Date()), [source]);

    expect(fireWon).toHaveBeenCalledTimes(1);
    expect(fireLost).not.toHaveBeenCalled();
    expect(fireAlsoWon).toHaveBeenCalledTimes(1);
  });

  it("an empty source list is a genuine no-op, not an error", async () => {
    await expect(
      runSchedulerTick(baseDeps(new Date()), []),
    ).resolves.toBeUndefined();
  });
});
