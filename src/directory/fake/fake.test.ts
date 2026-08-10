import { describe, expect, it } from "vitest";
import { createFakeDirectorySource } from "./index.js";

describe("createFakeDirectorySource", () => {
  it("returns an empty array with no rows configured", async () => {
    const source = createFakeDirectorySource();
    expect(await source.fetchRows()).toEqual([]);
  });

  it("returns the rows it was constructed with", async () => {
    const rows = [{ rowNumber: 2, fields: { Name: "Priya" } }];
    const source = createFakeDirectorySource(rows);
    expect(await source.fetchRows()).toEqual(rows);
  });

  it("returns updated rows after setRows", async () => {
    const source = createFakeDirectorySource();
    source.setRows([{ rowNumber: 3, fields: { Name: "Rahul" } }]);
    expect(await source.fetchRows()).toEqual([
      { rowNumber: 3, fields: { Name: "Rahul" } },
    ]);
  });
});
