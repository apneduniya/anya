import { describe, expect, it } from "vitest";
import { buildReminderOfferInstruction } from "./reminder-offer-instruction.js";

describe("buildReminderOfferInstruction", () => {
  it("names the real tool it tells the model to call", () => {
    expect(buildReminderOfferInstruction()).toContain("create_automation");
  });

  it("tells the model never to create one without being asked", () => {
    const instruction = buildReminderOfferInstruction();
    expect(instruction.toLowerCase()).toContain("never create one without being asked");
  });

  it("carves out the no-action exception explicitly, so the two instructions don't read as contradictory alone", () => {
    const instruction = buildReminderOfferInstruction();
    expect(instruction.toLowerCase()).toContain("pure announcement");
  });
});
