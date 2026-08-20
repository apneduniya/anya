import { describe, expect, it } from "vitest";
import { RESERVED_DIR_NAME, touchesReservedProfilePath } from "./profile.js";

describe("touchesReservedProfilePath", () => {
  it("matches the bare reserved directory name", () => {
    expect(touchesReservedProfilePath(RESERVED_DIR_NAME)).toBe(true);
  });

  it("matches a nested path inside the reserved directory", () => {
    expect(
      touchesReservedProfilePath(`${RESERVED_DIR_NAME}/Default/Cookies`),
    ).toBe(true);
  });

  it("is not fooled by a leading './' segment — the real bypass this fix closes", () => {
    expect(
      touchesReservedProfilePath(`./${RESERVED_DIR_NAME}/Default/Cookies`),
    ).toBe(true);
  });

  it("is not fooled by a redundant 'x/../' prefix — the other real bypass this fix closes", () => {
    expect(
      touchesReservedProfilePath(`x/../${RESERVED_DIR_NAME}/Default/Cookies`),
    ).toBe(true);
  });

  it("does not match an ordinary workspace path", () => {
    expect(touchesReservedProfilePath("notes.txt")).toBe(false);
    expect(touchesReservedProfilePath("a/b/notes.txt")).toBe(false);
  });

  it("does not match a path that merely starts with the same characters", () => {
    expect(
      touchesReservedProfilePath(`${RESERVED_DIR_NAME}-not-really/x`),
    ).toBe(false);
  });
});
