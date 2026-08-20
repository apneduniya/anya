import { describe, expect, it } from "vitest";
import { toJid } from "../transport/jid.js";
import { ambientWorkspaceScope } from "./scope.js";

const peer = toJid("919876500151@s.whatsapp.net");
const group = toJid("120363000000000151@g.us");

describe("ambientWorkspaceScope", () => {
  it("a DM turn's ambient workspace is the peer's private scope", () => {
    expect(ambientWorkspaceScope({ kind: "dm", peerJid: peer })).toEqual({
      kind: "private",
      ownerJid: peer,
    });
  });

  it("a group turn's ambient workspace is that group's scope", () => {
    expect(
      ambientWorkspaceScope({
        kind: "group",
        groupJid: group,
        configured: true,
      }),
    ).toEqual({ kind: "group", groupJid: group });
  });

  it("an unconfigured group turn still gets a distinct, real group scope", () => {
    // Two unconfigured groups must not share state (ADR 0013's own reasoning
    // for `configured`) — the ambient scope depends only on the group's JID.
    expect(
      ambientWorkspaceScope({
        kind: "group",
        groupJid: group,
        configured: false,
      }),
    ).toEqual({ kind: "group", groupJid: group });
  });
});
