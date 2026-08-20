import { describe, expect, it } from "vitest";
import { toJid } from "../transport/jid.js";
import { isEntitled, roomAllows, visibleTo } from "./visible.js";
import type { Asker, Grant, ResourceScope, TurnScope } from "./types.js";

const PRIYA = toJid("919876543210@s.whatsapp.net");
const RAHUL = toJid("919111111111@s.whatsapp.net");
const LEAD = toJid("919222222222@s.whatsapp.net");
const GROUP_A = toJid("120363000000000001@g.us");
const GROUP_B = toJid("120363000000000002@g.us");

function asker(overrides: Partial<Asker> = {}): Asker {
  return {
    jid: PRIYA,
    isOrganiser: false,
    groupJids: new Set([GROUP_A]),
    roleTierIds: new Set<string>(),
    ...overrides,
  };
}

function grant(overrides: Partial<Grant> = {}): Grant {
  return {
    subject: { kind: "person", jid: PRIYA },
    grantedByJid: LEAD,
    grantedAt: new Date("2026-08-01T00:00:00Z"),
    revokedAt: null,
    source: "manual",
    ...overrides,
  };
}

const inGroupA: TurnScope = {
  kind: "group",
  groupJid: GROUP_A,
  configured: true,
};
const inGroupB: TurnScope = {
  kind: "group",
  groupJid: GROUP_B,
  configured: true,
};
const inPriyaDm: TurnScope = { kind: "dm", peerJid: PRIYA };

const priyaPrivate: ResourceScope = { kind: "private", ownerJid: PRIYA };
const groupAScoped: ResourceScope = { kind: "group", groupJid: GROUP_A };
const groupBScoped: ResourceScope = { kind: "group", groupJid: GROUP_B };

describe("isEntitled — private has no override (plan 0001 §6 Q1)", () => {
  it("lets the owner see their own private row", () => {
    expect(isEntitled(asker(), priyaPrivate)).toBe(true);
  });

  it("does NOT let an organiser see someone else's private row", () => {
    expect(
      isEntitled(asker({ jid: RAHUL, isOrganiser: true }), priyaPrivate),
    ).toBe(false);
  });

  it("does not let another plain member see it either", () => {
    expect(isEntitled(asker({ jid: RAHUL }), priyaPrivate)).toBe(false);
  });
});

describe("isEntitled — group scope is per group (plan 0001, D1/S3/S8)", () => {
  it("lets a member of that group see it", () => {
    expect(isEntitled(asker(), groupAScoped)).toBe(true);
  });

  it("blocks a member of a different group", () => {
    expect(
      isEntitled(asker({ groupJids: new Set([GROUP_B]) }), groupAScoped),
    ).toBe(false);
  });

  it("blocks a DM-only contact who is in no group at all", () => {
    expect(isEntitled(asker({ groupJids: new Set() }), groupAScoped)).toBe(
      false,
    );
  });

  it("blocks someone who has left the group, since membership is read now (S6)", () => {
    const left = asker({ groupJids: new Set() });
    expect(isEntitled(left, groupAScoped)).toBe(false);
  });

  it("does not let an organiser bypass group membership", () => {
    expect(
      isEntitled(
        asker({ isOrganiser: true, groupJids: new Set() }),
        groupAScoped,
      ),
    ).toBe(false);
  });
});

describe("isEntitled — organisers scope", () => {
  it("is visible to an organiser_scope holder", () => {
    expect(
      isEntitled(asker({ isOrganiser: true }), { kind: "organisers" }),
    ).toBe(true);
  });

  it("is not visible to a plain member", () => {
    expect(isEntitled(asker(), { kind: "organisers" })).toBe(false);
  });
});

describe("isEntitled — internal is visible to nobody, ever", () => {
  it("hides it from a plain member", () => {
    expect(isEntitled(asker(), { kind: "internal" })).toBe(false);
  });

  it("hides it from an organiser", () => {
    expect(isEntitled(asker({ isOrganiser: true }), { kind: "internal" })).toBe(
      false,
    );
  });

  it("hides it even from someone holding an explicit grant", () => {
    expect(isEntitled(asker(), { kind: "internal" }, [grant()])).toBe(false);
  });
});

describe("isEntitled — grants (plan 0001, S12–S15)", () => {
  it("a person grant opens a resource the base scope would deny", () => {
    expect(isEntitled(asker({ jid: RAHUL }), priyaPrivate)).toBe(false);
    expect(
      isEntitled(asker({ jid: RAHUL }), priyaPrivate, [
        grant({ subject: { kind: "person", jid: RAHUL } }),
      ]),
    ).toBe(true);
  });

  it("a revoked grant stops future reads (S13)", () => {
    expect(
      isEntitled(asker({ jid: RAHUL }), priyaPrivate, [
        grant({
          subject: { kind: "person", jid: RAHUL },
          revokedAt: new Date("2026-08-10T00:00:00Z"),
        }),
      ]),
    ).toBe(false);
  });

  it("a role grant applies to whoever currently holds the tier (S14)", () => {
    expect(
      isEntitled(
        asker({ jid: RAHUL, roleTierIds: new Set(["tier-lead"]) }),
        priyaPrivate,
        [grant({ subject: { kind: "role", roleTierId: "tier-lead" } })],
      ),
    ).toBe(true);
  });

  it("and stops applying the moment they no longer hold it (S15)", () => {
    expect(
      isEntitled(asker({ jid: RAHUL, roleTierIds: new Set() }), priyaPrivate, [
        grant({ subject: { kind: "role", roleTierId: "tier-lead" } }),
      ]),
    ).toBe(false);
  });

  it("a group grant applies to current members of that group", () => {
    expect(
      isEntitled(
        asker({ jid: RAHUL, groupJids: new Set([GROUP_B]) }),
        priyaPrivate,
        [grant({ subject: { kind: "group", groupJid: GROUP_B } })],
      ),
    ).toBe(true);
  });
});

describe("roomAllows — content flows to narrower rooms, never broader", () => {
  it("allows a private row in the owner's own DM", () => {
    expect(roomAllows(inPriyaDm, priyaPrivate)).toBe(true);
  });

  it("blocks a private row from surfacing in a group, even for its owner", () => {
    expect(roomAllows(inGroupA, priyaPrivate)).toBe(false);
  });

  it("blocks an organisers-scoped row from surfacing in a group", () => {
    expect(roomAllows(inGroupA, { kind: "organisers" })).toBe(false);
  });

  it("allows a group row in its own group", () => {
    expect(roomAllows(inGroupA, groupAScoped)).toBe(true);
  });

  it("blocks a group row in a different group (S3)", () => {
    expect(roomAllows(inGroupB, groupAScoped)).toBe(false);
  });

  it("allows a group row to be repeated in a DM, which is narrower (S10)", () => {
    expect(roomAllows(inPriyaDm, groupAScoped)).toBe(true);
  });

  it("never allows internal anywhere", () => {
    expect(roomAllows(inPriyaDm, { kind: "internal" })).toBe(false);
    expect(roomAllows(inGroupA, { kind: "internal" })).toBe(false);
  });
});

describe("visibleTo — both halves are required", () => {
  it("hides an owner's own private memory while they are talking in the group", () => {
    // Entitled, but the room is broader than the row — the case a
    // person-only check would have missed and spoken aloud to the group.
    expect(isEntitled(asker(), priyaPrivate)).toBe(true);
    expect(visibleTo(asker(), inGroupA, priyaPrivate)).toBe(false);
  });

  it("shows it in their DM", () => {
    expect(visibleTo(asker(), inPriyaDm, priyaPrivate)).toBe(true);
  });

  it("shows a group row to a member in that group", () => {
    expect(visibleTo(asker(), inGroupA, groupAScoped)).toBe(true);
  });

  it("hides Group B's row from a turn running in Group A (D1)", () => {
    expect(
      visibleTo(
        asker({ groupJids: new Set([GROUP_A, GROUP_B]) }),
        inGroupA,
        groupBScoped,
      ),
    ).toBe(false);
  });
});
