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

/**
 * `KEY=` in a `.env` file loads as `""`, not `undefined`, and `prune()` only
 * strips `undefined` — so a blanked line sailed past zod's `.default()` and
 * became the empty string, or `0` for a coerced number.
 *
 * The worst instance was `ANYA_RELEVANCE_THRESHOLD=`, which yielded `0` while
 * the gate that reads it asks `score >= threshold` — always true. Blanking
 * the line, the ordinary way to unset a variable, silently turned the
 * relevance filter into "reply to everything". `.env.example` ships every one
 * of these keys with a value, so blanking is the natural way to back one out.
 */
describe("a blanked variable means 'use the default', never a degenerate value", () => {
  it.each([
    [
      "ANYA_RELEVANCE_THRESHOLD",
      (c: ReturnType<typeof loadConfig>) => c.relevance.threshold,
      70,
    ],
    [
      "ANYA_RELEVANCE_COOLDOWN_MINUTES",
      (c: ReturnType<typeof loadConfig>) => c.relevance.cooldownMinutes,
      5,
    ],
    [
      "ANYA_RELEVANCE_VOLUME_THRESHOLD",
      (c: ReturnType<typeof loadConfig>) => c.relevance.volumeThreshold,
      30,
    ],
    [
      "ANYA_RELEVANCE_VOLUME_WINDOW_MINUTES",
      (c: ReturnType<typeof loadConfig>) => c.relevance.volumeWindowMinutes,
      60,
    ],
    [
      "ANYA_MAX_PROACTIVE_PER_DAY",
      (c: ReturnType<typeof loadConfig>) => c.safety.maxProactivePerDay,
      3,
    ],
    [
      "ANYA_CONTINUATION_SAME_SENDER_WINDOW_MINUTES",
      (c: ReturnType<typeof loadConfig>) =>
        c.continuation.sameSenderWindowMinutes,
      5,
    ],
    [
      "ANYA_CONTINUATION_REPLY_TO_ANYA_THRESHOLD",
      (c: ReturnType<typeof loadConfig>) => c.continuation.replyToAnyaThreshold,
      65,
    ],
    [
      "ANYA_BUBBLE_DELAY_MULTIPLIER",
      (c: ReturnType<typeof loadConfig>) => c.multiBubble.delayMultiplier,
      1,
    ],
    [
      "ANYA_MESSAGE_DEBOUNCE_MS",
      (c: ReturnType<typeof loadConfig>) => c.messageBatching.debounceMs,
      2000,
    ],
    [
      "ANYA_MESSAGE_MAX_WAIT_MS",
      (c: ReturnType<typeof loadConfig>) => c.messageBatching.maxWaitMs,
      10000,
    ],
  ])("%s", (key, read, expected) => {
    expect(read(loadConfig({ ...minimal, [key]: "" }))).toBe(expected);
  });

  it.each([
    [
      "CHAPTER_TIMEZONE",
      (c: ReturnType<typeof loadConfig>) => c.chapterTimezone,
      "Asia/Kolkata",
    ],
    [
      "ANYA_MODEL_MAIN",
      (c: ReturnType<typeof loadConfig>) => c.model.main,
      "claude-sonnet-5",
    ],
    [
      "ANYA_MODEL_CHEAP",
      (c: ReturnType<typeof loadConfig>) => c.model.cheap,
      "gpt-4.1-mini",
    ],
    [
      "WHATSAPP_SESSION_DIR",
      (c: ReturnType<typeof loadConfig>) => c.whatsapp.sessionDir,
      ".wa-session",
    ],
    [
      "PHONE_DEFAULT_COUNTRY",
      (c: ReturnType<typeof loadConfig>) => c.phoneDefaultCountry,
      "IN",
    ],
  ])("%s", (key, read, expected) => {
    expect(read(loadConfig({ ...minimal, [key]: "" }))).toBe(expected);
  });

  // 0 does not mean "very permissive", it means the gate is off — and it was
  // reachable by accident. Turning the rule off is what ANYA_RELEVANCE_ENABLED
  // is for.
  it("rejects a relevance threshold of 0, which would disable the gate entirely", () => {
    expect(() =>
      loadConfig({ ...minimal, ANYA_RELEVANCE_THRESHOLD: "0" }),
    ).toThrow(/threshold/);
  });

  it("still rejects a non-numeric value rather than defaulting it away", () => {
    expect(() =>
      loadConfig({ ...minimal, ANYA_RELEVANCE_THRESHOLD: "banana" }),
    ).toThrow();
  });

  it("rejects a reply-to-Anya threshold of 0, same 'always on by accident' trap as relevance.threshold", () => {
    expect(() =>
      loadConfig({
        ...minimal,
        ANYA_CONTINUATION_REPLY_TO_ANYA_THRESHOLD: "0",
      }),
    ).toThrow(/replyToAnyaThreshold/);
  });
});

describe("continuation config defaults", () => {
  it("defaults the whole feature off, independent of ANYA_RELEVANCE_ENABLED", () => {
    const config = loadConfig({ ...minimal, ANYA_RELEVANCE_ENABLED: "true" });
    expect(config.continuation.enabled).toBe(false);
  });

  it("defaults the two sub-rules on, so enabling the master switch enables both", () => {
    const config = loadConfig(minimal);
    expect(config.continuation.sameSenderEnabled).toBe(true);
    expect(config.continuation.replyToAnyaEnabled).toBe(true);
  });
});

describe("multiBubble config defaults", () => {
  it("defaults to enabled — purely stylistic, not a new reason to speak", () => {
    expect(loadConfig(minimal).multiBubble.enabled).toBe(true);
  });

  it("defaults the delay multiplier to 1", () => {
    expect(loadConfig(minimal).multiBubble.delayMultiplier).toBe(1);
  });

  it("accepts 0 as a legitimate value (disables pacing, not a mistake)", () => {
    expect(
      loadConfig({ ...minimal, ANYA_BUBBLE_DELAY_MULTIPLIER: "0" }).multiBubble
        .delayMultiplier,
    ).toBe(0);
  });

  it("accepts a fractional multiplier", () => {
    expect(
      loadConfig({ ...minimal, ANYA_BUBBLE_DELAY_MULTIPLIER: "0.5" })
        .multiBubble.delayMultiplier,
    ).toBe(0.5);
  });
});

describe("messageBatching config defaults", () => {
  it("defaults debounceMs to 2000 and maxWaitMs to 10000 (lowered from 5000/25000 after a real 'too slow' report)", () => {
    const config = loadConfig(minimal);
    expect(config.messageBatching.debounceMs).toBe(2000);
    expect(config.messageBatching.maxWaitMs).toBe(10000);
  });

  it("accepts an operator override of either value", () => {
    const config = loadConfig({
      ...minimal,
      ANYA_MESSAGE_DEBOUNCE_MS: "3000",
      ANYA_MESSAGE_MAX_WAIT_MS: "15000",
    });
    expect(config.messageBatching.debounceMs).toBe(3000);
    expect(config.messageBatching.maxWaitMs).toBe(15000);
  });

  it("rejects 0 — a zero-length debounce/max-wait is a config mistake, not a legitimate value", () => {
    expect(() =>
      loadConfig({ ...minimal, ANYA_MESSAGE_DEBOUNCE_MS: "0" }),
    ).toThrow();
    expect(() =>
      loadConfig({ ...minimal, ANYA_MESSAGE_MAX_WAIT_MS: "0" }),
    ).toThrow();
  });

  it("rejects maxWaitMs < debounceMs — an inverted pair silently disables debouncing rather than erroring at runtime (Greptile P2)", () => {
    expect(() =>
      loadConfig({
        ...minimal,
        ANYA_MESSAGE_DEBOUNCE_MS: "5000",
        ANYA_MESSAGE_MAX_WAIT_MS: "1000",
      }),
    ).toThrow(/ANYA_MESSAGE_MAX_WAIT_MS must be >= ANYA_MESSAGE_DEBOUNCE_MS/);
  });

  it("accepts maxWaitMs === debounceMs (the boundary, not an inversion)", () => {
    const config = loadConfig({
      ...minimal,
      ANYA_MESSAGE_DEBOUNCE_MS: "5000",
      ANYA_MESSAGE_MAX_WAIT_MS: "5000",
    });
    expect(config.messageBatching.debounceMs).toBe(5000);
    expect(config.messageBatching.maxWaitMs).toBe(5000);
  });

  it("rejects a value beyond Node's real setTimeout range, which would silently fire almost immediately instead of waiting", () => {
    expect(() =>
      loadConfig({
        ...minimal,
        ANYA_MESSAGE_MAX_WAIT_MS: "2147483648",
      }),
    ).toThrow(/setTimeout range/);
  });
});
