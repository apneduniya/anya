import { describe, expect, it } from "vitest";
import { toJid } from "../transport/jid.js";
import { computePlan, type ExistingSyncGrant } from "./plan.js";
import type { MatchedRow } from "./matched-row.js";

const priya = toJid("919876500001@s.whatsapp.net");
const rahul = toJid("919876500002@s.whatsapp.net");

function row(overrides: Partial<MatchedRow> = {}): MatchedRow {
  return {
    rowNumber: 2,
    contactJid: priya,
    displayName: "Priya",
    domainText: "Web3",
    roleText: "Domain Lead",
    bio: null,
    socials: {},
    rawSourceData: {},
    domainSlug: "web3",
    roleTierSlug: "domain_lead",
    needsReview: false,
    reviewReason: null,
    ...overrides,
  };
}

const domainIds = new Map([
  ["web3", "domain-web3"],
  ["design", "domain-design"],
]);
const tierIds = new Map([
  ["domain_lead", "tier-domain-lead"],
  ["core", "tier-core"],
]);

describe("computePlan", () => {
  it("creates a domain-scoped grant for a fresh matched row with no existing grants", () => {
    const plan = computePlan([row()], [], domainIds, tierIds);
    expect(plan.grantsToCreate).toEqual([
      {
        contactJid: priya,
        domainId: "domain-web3",
        roleTierId: "tier-domain-lead",
      },
    ]);
    expect(plan.grantsToRevoke).toEqual([]);
  });

  it("creates an org-wide grant (domainId null) when domain text is blank", () => {
    const plan = computePlan(
      [
        row({
          domainText: "",
          domainSlug: null,
          roleText: "Top Lead",
          roleTierSlug: "core",
        }),
      ],
      [],
      domainIds,
      tierIds,
    );
    expect(plan.grantsToCreate).toEqual([
      { contactJid: priya, domainId: null, roleTierId: "tier-core" },
    ]);
  });

  it("does nothing when the desired grant already exists", () => {
    const existing: ExistingSyncGrant[] = [
      {
        id: "grant-1",
        contactJid: priya,
        domainId: "domain-web3",
        roleTierId: "tier-domain-lead",
      },
    ];
    const plan = computePlan([row()], existing, domainIds, tierIds);
    expect(plan.grantsToCreate).toEqual([]);
    expect(plan.grantsToRevoke).toEqual([]);
  });

  it("revokes a grant for someone no longer represented in the sync at all (case 6)", () => {
    const existing: ExistingSyncGrant[] = [
      {
        id: "grant-1",
        contactJid: rahul,
        domainId: "domain-web3",
        roleTierId: "tier-domain-lead",
      },
    ];
    // Rahul isn't in the current rows at all — removed from the sheet.
    const plan = computePlan(
      [row({ contactJid: priya })],
      existing,
      domainIds,
      tierIds,
    );
    expect(plan.grantsToRevoke).toEqual([
      {
        grantId: "grant-1",
        reason: "no longer represented in the current directory sync",
      },
    ]);
  });

  it("revokes the old tier and creates the new one on a role change (case 7) — never an in-place update", () => {
    const existing: ExistingSyncGrant[] = [
      {
        id: "grant-1",
        contactJid: priya,
        domainId: "domain-web3",
        roleTierId: "tier-core",
      },
    ];
    // Priya is now domain_lead in web3, was core.
    const plan = computePlan([row()], existing, domainIds, tierIds);
    expect(plan.grantsToRevoke).toEqual([
      {
        grantId: "grant-1",
        reason: "no longer represented in the current directory sync",
      },
    ]);
    expect(plan.grantsToCreate).toEqual([
      {
        contactJid: priya,
        domainId: "domain-web3",
        roleTierId: "tier-domain-lead",
      },
    ]);
  });

  it("revokes BOTH grants when two existing grants share a key that's no longer desired — never collapses duplicates", () => {
    // The schema deliberately allows two active grants with the same
    // (contactJid, domainId, roleTierId) — no partial-unique index. If either
    // is silently dropped from consideration, it becomes permanently
    // unrevokable: its key never appears again once nothing desires it.
    const existing: ExistingSyncGrant[] = [
      {
        id: "grant-1",
        contactJid: rahul,
        domainId: "domain-web3",
        roleTierId: "tier-domain-lead",
      },
      {
        id: "grant-2",
        contactJid: rahul,
        domainId: "domain-web3",
        roleTierId: "tier-domain-lead",
      },
    ];
    // Rahul isn't in the current rows at all.
    const plan = computePlan(
      [row({ contactJid: priya })],
      existing,
      domainIds,
      tierIds,
    );
    expect(plan.grantsToRevoke).toHaveLength(2);
    expect(plan.grantsToRevoke.map((g) => g.grantId).sort()).toEqual([
      "grant-1",
      "grant-2",
    ]);
  });

  it("never revokes a grant that wasn't passed in as an existing sync grant — the caller's job to exclude manual ones", () => {
    // Simulates: a manual grant exists in the DB but the caller (reconcile
    // orchestration) only ever passes source: "directory_sync" grants here.
    // With an empty existing list, there is nothing this function could
    // possibly revoke, by construction.
    const plan = computePlan(
      [row({ contactJid: rahul })],
      [],
      domainIds,
      tierIds,
    );
    expect(plan.grantsToRevoke).toEqual([]);
  });

  it("flags a row whose domain text is non-blank but has no match", () => {
    const plan = computePlan(
      [
        row({
          needsReview: true,
          reviewReason:
            'domain text "Blockchain" didn\'t match any configured domain',
        }),
      ],
      [],
      domainIds,
      tierIds,
    );
    expect(plan.flaggedRows).toEqual([
      {
        rowNumber: 2,
        reason: 'domain text "Blockchain" didn\'t match any configured domain',
      },
    ]);
  });

  it("does not create a grant for a flagged (unmatched) row", () => {
    const plan = computePlan(
      [
        row({
          roleTierSlug: null,
          needsReview: true,
          reviewReason: "no match",
        }),
      ],
      [],
      domainIds,
      tierIds,
    );
    expect(plan.grantsToCreate).toEqual([]);
  });

  it("still upserts a profile for a row with no role at all — a general member with no grant", () => {
    const plan = computePlan(
      [
        row({
          domainText: "",
          domainSlug: null,
          roleText: "",
          roleTierSlug: null,
        }),
      ],
      [],
      domainIds,
      tierIds,
    );
    expect(plan.grantsToCreate).toEqual([]);
    expect(plan.profileUpserts).toHaveLength(1);
    expect(plan.flaggedRows).toEqual([]);
  });

  it("degrades to a flagged row, not a crash, if a matched slug isn't in the id map (stale map)", () => {
    const plan = computePlan(
      [row({ roleTierSlug: "some-removed-tier" })],
      [],
      domainIds,
      tierIds,
    );
    expect(plan.grantsToCreate).toEqual([]);
    expect(plan.flaggedRows).toHaveLength(1);
    expect(plan.flaggedRows[0]?.reason).toContain("not found");
  });

  it("upserts a contact for every row regardless of grant outcome", () => {
    const plan = computePlan(
      [row({ contactJid: priya }), row({ contactJid: rahul, rowNumber: 3 })],
      [],
      domainIds,
      tierIds,
    );
    expect(plan.contactUpserts).toHaveLength(2);
  });
});
