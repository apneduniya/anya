import { describe, expect, it } from "vitest";
import { toJid } from "../transport/jid.js";
import { deriveTurnScope } from "./derive.js";

const GROUP_A = "120363000000000001@g.us";
const GROUP_UNKNOWN = "120363000000000009@g.us";
const PRIYA = "919876543210@s.whatsapp.net";

const configured = new Set([GROUP_A]);

describe("deriveTurnScope", () => {
  it("derives a group scope from a configured group chat", () => {
    expect(
      deriveTurnScope({
        chatId: GROUP_A,
        isGroup: true,
        configuredGroupJids: configured,
      }),
    ).toEqual({ kind: "group", groupJid: toJid(GROUP_A), configured: true });
  });

  it("derives a distinct group scope for an unconfigured group, not a shared bucket", () => {
    expect(
      deriveTurnScope({
        chatId: GROUP_UNKNOWN,
        isGroup: true,
        configuredGroupJids: configured,
      }),
    ).toEqual({
      kind: "group",
      groupJid: toJid(GROUP_UNKNOWN),
      configured: false,
    });
  });

  it("derives a dm scope from a 1:1 chat, whose chatId is the peer's own jid", () => {
    expect(
      deriveTurnScope({
        chatId: PRIYA,
        isGroup: false,
        configuredGroupJids: configured,
      }),
    ).toEqual({ kind: "dm", peerJid: toJid(PRIYA) });
  });

  it("treats an empty configured set as discovery mode rather than an error", () => {
    expect(
      deriveTurnScope({
        chatId: GROUP_A,
        isGroup: true,
        configuredGroupJids: new Set(),
      }),
    ).toEqual({ kind: "group", groupJid: toJid(GROUP_A), configured: false });
  });
});
