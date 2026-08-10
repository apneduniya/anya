import { describe, expect, it } from "vitest";
import { loadConfig } from "./index.js";

const minimal = {
  DATABASE_URL: "postgresql://u:p@h/db",
  // authMethod defaults to "pairing", which requires a phone number — see the
  // dedicated tests below for the cross-field validation itself.
  WHATSAPP_PHONE_NUMBER: "911234567890",
} satisfies NodeJS.ProcessEnv;

describe("loadConfig", () => {
  it("rejects a missing DATABASE_URL rather than starting half-configured", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL is required/);
  });

  it("defaults the safety switches ON so a fresh deploy cannot message the group", () => {
    const config = loadConfig(minimal);
    expect(config.safety.dryRun).toBe(true);
    expect(config.safety.shadowMode).toBe(true);
  });

  it("defaults the chapter timezone to IST, not UTC", () => {
    expect(loadConfig(minimal).chapterTimezone).toBe("Asia/Kolkata");
  });

  it("rejects a non-boolean safety switch instead of coercing it to false", () => {
    expect(() => loadConfig({ ...minimal, ANYA_DRY_RUN: "no" })).toThrow(
      /safety.dryRun/,
    );
  });

  it("keeps write-path and read-path credentials in separate objects", () => {
    const config = loadConfig({
      ...minimal,
      X_API_KEY: "w",
      HIKERAPI_KEY: "r",
    });
    expect(config.publish.x.apiKey).toBe("w");
    expect(config.listen.hikerApiKey).toBe("r");
    expect(Object.values(config.listen)).not.toContain("w");
  });

  it("requires a phone number when auth method is pairing (the default)", () => {
    expect(() => loadConfig({ DATABASE_URL: minimal.DATABASE_URL })).toThrow(
      /WHATSAPP_PHONE_NUMBER is required when WHATSAPP_AUTH_METHOD=pairing/,
    );
  });

  it("does not require a phone number under QR auth", () => {
    const config = loadConfig({
      DATABASE_URL: minimal.DATABASE_URL,
      WHATSAPP_AUTH_METHOD: "qr",
    });
    expect(config.whatsapp.authMethod).toBe("qr");
    expect(config.whatsapp.phoneNumber).toBeUndefined();
  });

  it("treats an unset WHATSAPP_GROUP_JID as discovery mode, not a boot failure", () => {
    const config = loadConfig(minimal);
    expect(config.whatsapp.groupJid).toBe("");
  });

  it("rejects a phone number with a leading '+' or non-digit characters", () => {
    expect(() =>
      loadConfig({ ...minimal, WHATSAPP_PHONE_NUMBER: "+91 1234567890" }),
    ).toThrow(/8-15 digits/);
  });

  it("treats an empty WHATSAPP_PHONE_NUMBER the same as unset, not a regex failure", () => {
    expect(() => loadConfig({ ...minimal, WHATSAPP_PHONE_NUMBER: "" })).toThrow(
      /WHATSAPP_PHONE_NUMBER is required/,
    );
  });

  it("defaults the command prefix to '/'", () => {
    expect(loadConfig(minimal).whatsapp.commandPrefix).toBe("/");
  });

  it("rejects an empty command prefix rather than silently matching every message", () => {
    expect(() =>
      loadConfig({ ...minimal, WHATSAPP_COMMAND_PREFIX: "" }),
    ).toThrow();
  });

  it("leaves organizationSlug unset by default — found without being named (ADR 0008)", () => {
    expect(loadConfig(minimal).organizationSlug).toBeUndefined();
  });

  it("treats an empty ORGANIZATION_SLUG the same as unset", () => {
    expect(
      loadConfig({ ...minimal, ORGANIZATION_SLUG: "" }).organizationSlug,
    ).toBeUndefined();
  });
});
