import { describe, expect, it } from "vitest";
import { CAPABILITY_KEYS } from "./capabilities.js";
import { resolveAccess } from "./access.js";
import { toJid } from "../transport/jid.js";

const contactJid = toJid("919876543210@s.whatsapp.net");
// Neither branch under test here reaches the database — the delegating branch
// (an existing organization) is covered end to end by capabilities.live.test.ts.
const unusedDb = {} as never;

describe("resolveAccess", () => {
  it("grants every capability key unconditionally for the organiser DM, before checking anything else", async () => {
    const caps = await resolveAccess(unusedDb, {
      isFromOrganiserDm: true,
      isFromCreatorJid: false,
      organization: null, // even with no organization seeded yet
      contactJid,
    });
    expect(Array.from(caps).sort()).toEqual(Array.from(CAPABILITY_KEYS).sort());
  });

  it("grants every capability key unconditionally for a configured creator JID too", async () => {
    const caps = await resolveAccess(unusedDb, {
      isFromOrganiserDm: false,
      isFromCreatorJid: true,
      organization: null,
      contactJid,
    });
    expect(Array.from(caps).sort()).toEqual(Array.from(CAPABILITY_KEYS).sort());
  });

  it("resolves to no capabilities at all when no organization has been seeded yet", async () => {
    const caps = await resolveAccess(unusedDb, {
      isFromOrganiserDm: false,
      isFromCreatorJid: false,
      organization: null,
      contactJid,
    });
    expect(caps.size).toBe(0);
  });
});
