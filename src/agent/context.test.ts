import { describe, expect, it } from "vitest";
import { assembleContext, buildTurnPrompt } from "./context.js";
import { toJid } from "../transport/jid.js";
import type { Db } from "../db/index.js";

const jid = toJid("919876500099@s.whatsapp.net");

describe("assembleContext", () => {
  it("returns no directory block without touching the DB when organizationId is null (organiser-DM bypass, pre-seed)", async () => {
    const dbThatMustNotBeQueried = {
      query: {
        directoryProfiles: {
          findFirst: () => {
            throw new Error("must not be called when organizationId is null");
          },
        },
      },
    } as unknown as Db;

    const context = await assembleContext(dbThatMustNotBeQueried, null, jid);
    expect(context.directoryProfileBlock).toBeNull();
  });
});

describe("buildTurnPrompt", () => {
  it("returns the bare message text when there is no directory block", () => {
    expect(buildTurnPrompt({ directoryProfileBlock: null }, "hi anya")).toBe(
      "hi anya",
    );
  });

  it("prepends the directory block ahead of the message text", () => {
    const prompt = buildTurnPrompt(
      { directoryProfileBlock: "[About the person...]\nName: Priya" },
      "what's my role?",
    );
    expect(prompt).toBe(
      "[About the person...]\nName: Priya\n\nwhat's my role?",
    );
  });
});
