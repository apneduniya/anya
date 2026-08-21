import { describe, expect, it } from "vitest";
import { extractRetractMarker } from "./retract-marker.js";

describe("extractRetractMarker", () => {
  it("leaves an ordinary reply untouched", () => {
    expect(extractRetractMarker("Anya found three tasks.")).toEqual({
      text: "Anya found three tasks.",
      retract: false,
    });
  });

  it("strips the marker and flags the retraction", () => {
    expect(extractRetractMarker("Sorry, taking that back. [[retract]]")).toEqual({
      text: "Sorry, taking that back.",
      retract: true,
    });
  });

  it("collapses repeats to one retraction", () => {
    // Retracting the same run twice is meaningless, and the second pass would
    // find nothing left to delete.
    expect(extractRetractMarker("[[retract]] oops [[retract]]")).toEqual({
      text: "oops",
      retract: true,
    });
  });

  it("is case-insensitive, because the model's casing is not a contract", () => {
    expect(extractRetractMarker("done [[RETRACT]]").retract).toBe(true);
  });

  it("ignores anything that only looks like the marker", () => {
    // A near-miss must not silently delete a message. The pattern is exact.
    for (const near of ["[[retract:all]]", "[retract]", "[[ retract ]]"]) {
      const result = extractRetractMarker(`text ${near}`);
      expect(result.retract).toBe(false);
      expect(result.text).toContain(near);
    }
  });

  it("never leaves the marker visible when it fired", () => {
    // The failure this guards is cosmetic but public: an unstripped marker
    // reaches the group as literal [[...]] noise.
    expect(extractRetractMarker("a [[retract]] b").text).not.toContain("[[");
  });
});
