import { describe, expect, it } from "vitest";
import { resolveRole } from "./role.js";

describe("resolveRole", () => {
  it("trusts the pre-configured organiser DM outright, regardless of contactRole", () => {
    expect(
      resolveRole({
        isGroupMessage: false,
        isFromConfiguredGroup: false,
        isFromOrganiserDm: true,
        contactRole: null,
      }),
    ).toBe("organiser");
  });

  it("uses the stored contact role for a message from the configured group", () => {
    expect(
      resolveRole({
        isGroupMessage: true,
        isFromConfiguredGroup: true,
        isFromOrganiserDm: false,
        contactRole: "core",
      }),
    ).toBe("core");
  });

  it("defaults to member for a configured-group message with no stored role yet", () => {
    expect(
      resolveRole({
        isGroupMessage: true,
        isFromConfiguredGroup: true,
        isFromOrganiserDm: false,
        contactRole: null,
      }),
    ).toBe("member");
  });

  it("resolves to unknown for a DM from someone who is not the organiser", () => {
    expect(
      resolveRole({
        isGroupMessage: false,
        isFromConfiguredGroup: false,
        isFromOrganiserDm: false,
        contactRole: "organiser",
      }),
    ).toBe("unknown");
  });

  it("resolves to unknown for a message from a group other than the configured one", () => {
    expect(
      resolveRole({
        isGroupMessage: true,
        isFromConfiguredGroup: false,
        isFromOrganiserDm: false,
        contactRole: "organiser",
      }),
    ).toBe("unknown");
  });

  it("never promotes on its own — contactRole is read verbatim, no waAdmin input exists here", () => {
    // resolveRole's signature has no waAdmin field at all: promotion is
    // sync.ts's job, this function only reads what's already been decided.
    expect(
      resolveRole({
        isGroupMessage: true,
        isFromConfiguredGroup: true,
        isFromOrganiserDm: false,
        contactRole: "member",
      }),
    ).toBe("member");
  });
});
