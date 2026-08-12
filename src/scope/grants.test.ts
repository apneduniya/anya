import { describe, expect, it } from "vitest";
import { toJid } from "../transport/jid.js";
import { canShare, type ShareRequest } from "./grants.js";
import type { Asker, GrantSubject, ResourceScope } from "./types.js";

const PRIYA = toJid("919876543210@s.whatsapp.net");
const RAHUL = toJid("919111111111@s.whatsapp.net");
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

const priyaPrivate: ResourceScope = { kind: "private", ownerJid: PRIYA };
const groupAScoped: ResourceScope = { kind: "group", groupJid: GROUP_A };

function request(overrides: Partial<ShareRequest> = {}): ShareRequest {
  return {
    scope: groupAScoped,
    subject: { kind: "person", jid: RAHUL } satisfies GrantSubject,
    reachedViaGrantOnly: false,
    hasShareCapability: false,
    ...overrides,
  };
}

describe("canShare — rule 1: the subject may always share their own record", () => {
  it("lets an owner share their own private row with no capability at all", () => {
    // Consent, not permission. Gating this would contradict the project's own
    // non-negotiable that a person's record is theirs.
    expect(
      canShare(
        asker(),
        request({ scope: priyaPrivate, hasShareCapability: false }),
      ),
    ).toEqual({ allowed: true });
  });

  it("does not extend that to someone else's private row", () => {
    expect(
      canShare(
        asker({ jid: RAHUL }),
        request({ scope: priyaPrivate, hasShareCapability: false }),
      ),
    ).toEqual({ allowed: false, refusal: "not_owner_and_no_capability" });
  });
});

describe("canShare — rule 2: everything else needs share_scope", () => {
  it("refuses a group row without the capability", () => {
    expect(canShare(asker(), request())).toEqual({
      allowed: false,
      refusal: "not_owner_and_no_capability",
    });
  });

  it("allows it with the capability", () => {
    expect(canShare(asker(), request({ hasShareCapability: true }))).toEqual({
      allowed: true,
    });
  });
});

describe("canShare — rule 3: attenuation, you cannot grant access you lack", () => {
  it("refuses sharing into a group the sharer is not in", () => {
    expect(
      canShare(
        asker({ groupJids: new Set([GROUP_A]) }),
        request({
          subject: { kind: "group", groupJid: GROUP_B },
          hasShareCapability: true,
        }),
      ),
    ).toEqual({ allowed: false, refusal: "target_group_not_joined" });
  });

  it("allows it when the sharer is in both", () => {
    expect(
      canShare(
        asker({ groupJids: new Set([GROUP_A, GROUP_B]) }),
        request({
          subject: { kind: "group", groupJid: GROUP_B },
          hasShareCapability: true,
        }),
      ),
    ).toEqual({ allowed: true });
  });

  it("applies attenuation even to an owner sharing their own record", () => {
    // Rule 1 is about consent to share *your own fact*, not a licence to seed
    // a room you have no access to yourself.
    expect(
      canShare(
        asker({ groupJids: new Set([GROUP_A]) }),
        request({
          scope: priyaPrivate,
          subject: { kind: "group", groupJid: GROUP_B },
        }),
      ),
    ).toEqual({ allowed: false, refusal: "target_group_not_joined" });
  });
});

describe("canShare — rule 4: no transitive re-sharing", () => {
  it("refuses when the sharer only reached the row through a grant", () => {
    expect(
      canShare(
        asker({ jid: RAHUL }),
        request({ reachedViaGrantOnly: true, hasShareCapability: true }),
      ),
    ).toEqual({ allowed: false, refusal: "reached_via_grant_only" });
  });

  it("overrides rule 1 — even the apparent owner cannot re-share second-hand access", () => {
    // Ordering is load-bearing: checking rule 4 last would let a share_scope
    // holder launder a grant they themselves only received.
    expect(
      canShare(
        asker(),
        request({
          scope: priyaPrivate,
          reachedViaGrantOnly: true,
          hasShareCapability: true,
        }),
      ),
    ).toEqual({ allowed: false, refusal: "reached_via_grant_only" });
  });
});

describe("canShare — refusals are distinguishable", () => {
  it("returns three different reasons, because they need different things said", () => {
    const reasons = new Set(
      [
        canShare(asker(), request()),
        canShare(
          asker(),
          request({
            subject: { kind: "group", groupJid: GROUP_B },
            hasShareCapability: true,
          }),
        ),
        canShare(asker(), request({ reachedViaGrantOnly: true })),
      ].map((d) => (d.allowed ? "allowed" : d.refusal)),
    );
    expect(reasons).toEqual(
      new Set([
        "not_owner_and_no_capability",
        "target_group_not_joined",
        "reached_via_grant_only",
      ]),
    );
  });
});
