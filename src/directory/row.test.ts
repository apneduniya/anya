import { describe, expect, it } from "vitest";
import { parseRows, type DirectoryColumnConfig } from "./row.js";
import type { RawDirectoryRow } from "./types.js";

const columns: DirectoryColumnConfig = {
  phone: "Phone",
  name: "Name",
  domain: "Domain",
  role: "Role",
  bio: "Details",
};
const socialColumns = { instagram: "Instagram", linkedin: "LinkedIn" };

function row(
  rowNumber: number,
  fields: Record<string, string>,
): RawDirectoryRow {
  return { rowNumber, fields };
}

describe("parseRows", () => {
  it("parses a clean row into a contactJid derived from the phone number", () => {
    const result = parseRows(
      [
        row(2, {
          Phone: "9876543210",
          Name: "Priya",
          Domain: "Web3",
          Role: "Domain Lead",
        }),
      ],
      columns,
      socialColumns,
      "IN",
    );
    expect(result.skipped).toEqual([]);
    expect(result.parsed).toHaveLength(1);
    expect(result.parsed[0]?.contactJid).toBe("919876543210@s.whatsapp.net");
    expect(result.parsed[0]?.displayName).toBe("Priya");
  });

  it("strips a leading @ from social handles but leaves everything else as-is", () => {
    const result = parseRows(
      [
        row(2, {
          Phone: "9876543210",
          Instagram: "@priya.codes",
          LinkedIn: "linkedin.com/in/priya",
        }),
      ],
      columns,
      socialColumns,
      "IN",
    );
    expect(result.parsed[0]?.socials).toEqual({
      instagram: "priya.codes",
      linkedin: "linkedin.com/in/priya",
    });
  });

  it("omits a social platform entirely when its column is blank", () => {
    const result = parseRows(
      [row(2, { Phone: "9876543210", Instagram: "" })],
      columns,
      socialColumns,
      "IN",
    );
    expect(result.parsed[0]?.socials).toEqual({});
  });

  it("skips a row with an unparseable phone number, names the reason", () => {
    const result = parseRows(
      [row(5, { Phone: "N/A" })],
      columns,
      socialColumns,
      "IN",
    );
    expect(result.parsed).toEqual([]);
    expect(result.skipped).toEqual([
      { rowNumber: 5, reason: 'unparseable phone number: "N/A"' },
    ]);
  });

  it("skips BOTH rows on a duplicate phone number — never picks a winner", () => {
    const result = parseRows(
      [
        row(3, { Phone: "9876543210", Name: "First entry" }),
        row(9, { Phone: "9876543210", Name: "Second entry" }),
      ],
      columns,
      socialColumns,
      "IN",
    );
    expect(result.parsed).toEqual([]);
    expect(result.skipped).toHaveLength(2);
    expect(result.skipped[0]).toMatchObject({ rowNumber: 3 });
    expect(result.skipped[0]?.reason).toContain("row(s) 9");
    expect(result.skipped[1]).toMatchObject({ rowNumber: 9 });
    expect(result.skipped[1]?.reason).toContain("row(s) 3");
  });

  it("does not skip two rows with genuinely different phone numbers", () => {
    const result = parseRows(
      [row(3, { Phone: "9876543210" }), row(9, { Phone: "9876543211" })],
      columns,
      socialColumns,
      "IN",
    );
    expect(result.skipped).toEqual([]);
    expect(result.parsed).toHaveLength(2);
  });

  it("treats a blank name/domain/role/bio as null/empty rather than throwing", () => {
    const result = parseRows(
      [row(2, { Phone: "9876543210" })],
      columns,
      socialColumns,
      "IN",
    );
    expect(result.parsed[0]).toMatchObject({
      displayName: null,
      domainText: "",
      roleText: "",
      bio: null,
    });
  });

  it("archives the raw row fields verbatim as rawSourceData", () => {
    const fields = {
      Phone: "9876543210",
      Name: "Priya",
      Extra: "unexpected column",
    };
    const result = parseRows([row(2, fields)], columns, socialColumns, "IN");
    expect(result.parsed[0]?.rawSourceData).toEqual(fields);
  });
});
