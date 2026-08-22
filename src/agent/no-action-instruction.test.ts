import { describe, expect, it } from "vitest";
import { buildNoActionInstruction } from "./no-action-instruction.js";

describe("buildNoActionInstruction", () => {
  it("never names the real chapter member the motivating incident involved", () => {
    // Round 2 of review found "Krish" (the real production member this
    // instruction was written from) used as the example name in the
    // instruction actually sent to the model, every turn, forever — fixed
    // to a name that doesn't collide with anyone real. This is the
    // regression guard for that fix, not a test of prose quality.
    expect(buildNoActionInstruction().toLowerCase()).not.toContain("krish");
  });

  it("tells the model an empty reply is a valid, complete answer", () => {
    const instruction = buildNoActionInstruction();
    expect(instruction).toContain("leave your reply completely empty");
  });

  it("tells the model not to narrate its own decision that nothing is needed", () => {
    const instruction = buildNoActionInstruction();
    expect(instruction.toLowerCase()).toContain("no action is needed");
  });

  it("carves out the reminder-offer exception, so the two instructions don't read as contradictory alone", () => {
    const instruction = buildNoActionInstruction();
    expect(instruction.toLowerCase()).toContain("date or time");
  });
});
