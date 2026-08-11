import { describe, expect, it } from "vitest";
import { assembleContext, buildTurnPrompt } from "./context.js";
import { toJid } from "../transport/jid.js";
import type { Db } from "../db/index.js";

const jid = toJid("919876500099@s.whatsapp.net");
const orgId = "11111111-1111-1111-1111-111111111111";

function dbWith(
  org: { creatorContacts: string[] } | undefined,
  profile: unknown = undefined,
): Db {
  return {
    query: {
      directoryProfiles: { findFirst: async () => profile },
      organizations: { findFirst: async () => org },
    },
  } as unknown as Db;
}

describe("assembleContext", () => {
  it("returns no blocks without touching the DB when organizationId is null (organiser-DM bypass, pre-seed)", async () => {
    const dbThatMustNotBeQueried = {
      query: {
        directoryProfiles: {
          findFirst: () => {
            throw new Error("must not be called when organizationId is null");
          },
        },
        organizations: {
          findFirst: () => {
            throw new Error("must not be called when organizationId is null");
          },
        },
      },
    } as unknown as Db;

    const context = await assembleContext(dbThatMustNotBeQueried, null, jid);
    expect(context.directoryProfileBlock).toBeNull();
    expect(context.creatorNoteBlock).toBeNull();
  });

  it("returns no creator note when the sender's JID isn't in creatorContacts", async () => {
    const context = await assembleContext(
      dbWith({ creatorContacts: [] }),
      orgId,
      jid,
    );
    expect(context.creatorNoteBlock).toBeNull();
  });

  it("returns a creator note when the sender's JID is in creatorContacts", async () => {
    const context = await assembleContext(
      dbWith({ creatorContacts: [jid] }),
      orgId,
      jid,
    );
    expect(context.creatorNoteBlock).toContain("Creator");
  });

  it("returns no creator note when the organization row is missing (pre-seed edge case)", async () => {
    const context = await assembleContext(dbWith(undefined), orgId, jid);
    expect(context.creatorNoteBlock).toBeNull();
  });

  it("returns no group context block when no group is given", async () => {
    const context = await assembleContext(
      dbWith({ creatorContacts: [] }),
      orgId,
      jid,
    );
    expect(context.groupContextBlock).toBeNull();
  });

  it("returns a group context block naming the group's label and audience, tone-only", async () => {
    const context = await assembleContext(
      dbWith({ creatorContacts: [] }),
      orgId,
      jid,
      {
        jid: "120363000000000000@g.us",
        label: "Web3",
        domainId: "some-domain-id",
        audienceTiers: ["domain_lead", "core"],
      },
    );
    expect(context.groupContextBlock).toContain("Web3");
    expect(context.groupContextBlock).toContain("domain_lead, core");
    expect(context.groupContextBlock).toContain("tone context only");
  });

  it("still returns a group context block when organizationId is null (organiser-DM bypass)", async () => {
    const context = await assembleContext(
      { query: {} } as unknown as Db,
      null,
      jid,
      { jid: "x@g.us", label: "Main", domainId: null, audienceTiers: [] },
    );
    expect(context.groupContextBlock).toContain("Main");
  });
});

describe("buildTurnPrompt", () => {
  it("returns the bare message text when there are no context blocks", () => {
    expect(
      buildTurnPrompt(
        {
          directoryProfileBlock: null,
          creatorNoteBlock: null,
          groupContextBlock: null,
        },
        "hi anya",
      ),
    ).toBe("hi anya");
  });

  it("prepends the directory block ahead of the message text", () => {
    const prompt = buildTurnPrompt(
      {
        directoryProfileBlock: "[About the person...]\nName: Priya",
        creatorNoteBlock: null,
        groupContextBlock: null,
      },
      "what's my role?",
    );
    expect(prompt).toBe(
      "[About the person...]\nName: Priya\n\nwhat's my role?",
    );
  });

  it("includes every present block, in order: directory, creator, group", () => {
    const prompt = buildTurnPrompt(
      {
        directoryProfileBlock: "[About the person...]\nName: Priya",
        creatorNoteBlock: "[Creator note]",
        groupContextBlock: "[Group note]",
      },
      "hi",
    );
    expect(prompt).toBe(
      "[About the person...]\nName: Priya\n\n[Creator note]\n\n[Group note]\n\nhi",
    );
  });
});
