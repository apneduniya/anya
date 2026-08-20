/**
 * `canAccessWorkspace` against a real Postgres — specifically the two things
 * `access.test.ts` (a fake-DB unit test, if one exists) can't honestly prove:
 * that `getOrCreateWorkspaceId` and `loadGrantsFor(db, "workspace", ...)` wire
 * together correctly for a real `workspaces` row, and that a role-subject
 * grant genuinely round-trips through `subject_role_tier_id`'s real FK to
 * `role_tiers`.
 *
 * Covers all four `ResourceScope` kinds, plus grant-widening by person, role,
 * and group — the same four rules `scope/grants.live.test.ts` already proves
 * for memories, just for `resourceKind: "workspace"` instead.
 *
 * Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  contacts,
  organizations,
  roleGrants,
  roleTiers,
  scopeGrants,
  workspaces,
} from "../db/schema.js";
import { insertGrant } from "../scope/grants.js";
import type { Asker, ResourceScope, TurnScope } from "../scope/types.js";
import { toJid } from "../transport/jid.js";
import type { Jid } from "../transport/types.js";
import { canAccessWorkspace } from "./access.js";
import { getOrCreateWorkspaceId } from "./repository.js";

const config = loadConfig();
let handle: DbHandle;

const owner = toJid("919876500141@s.whatsapp.net");
const other = toJid("919876500142@s.whatsapp.net");
const roleHolder = toJid("919876500143@s.whatsapp.net");
// Distinct owners per grant-widening test — each `it` block below inserts an
// un-revoked grant and never tears it down mid-file, so reusing one scope
// across those tests would let an earlier test's grant contaminate a later
// one's "before the grant" assertion (caught by a real live-suite failure:
// the role-grant test's `nonHolder` check saw `true` because `other` already
// held a person-grant from the preceding test on the same scope).
const personGrantOwner = toJid("919876500144@s.whatsapp.net");
const roleGrantOwner = toJid("919876500145@s.whatsapp.net");
const groupGrantOwner = toJid("919876500146@s.whatsapp.net");
const groupA = toJid("120363000000000141@g.us");
const groupB = toJid("120363000000000142@g.us");

const ORG_SLUG = `workspace-access-live-${randomUUID().slice(0, 8)}`;
let organizationId: string;
let coreTierId: string;

const allScopes: ResourceScope[] = [
  { kind: "private", ownerJid: owner },
  { kind: "group", groupJid: groupA },
  { kind: "organisers" },
  { kind: "internal" },
];

function dm(peerJid: Jid): TurnScope {
  return { kind: "dm", peerJid };
}
function inGroup(groupJid: Jid): TurnScope {
  return { kind: "group", groupJid, configured: true };
}

function asker(jid: Jid, overrides: Partial<Omit<Asker, "jid">> = {}): Asker {
  return {
    jid,
    isOrganiser: overrides.isOrganiser ?? false,
    groupJids: overrides.groupJids ?? new Set<Jid>(),
    roleTierIds: overrides.roleTierIds ?? new Set<string>(),
  };
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);

  await handle.db
    .insert(contacts)
    .values([
      { jid: owner },
      { jid: other },
      { jid: roleHolder },
      { jid: personGrantOwner },
      { jid: roleGrantOwner },
      { jid: groupGrantOwner },
    ])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Workspace Access Live Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  const [tier] = await handle.db
    .insert(roleTiers)
    .values({
      organizationId,
      slug: "core",
      name: "Core",
      rank: 30,
      capabilities: {},
    })
    .returning({ id: roleTiers.id });
  if (!tier) throw new Error("fixture role tier insert returned no row");
  coreTierId = tier.id;

  await handle.db.insert(roleGrants).values({
    organizationId,
    contactJid: roleHolder,
    roleTierId: coreTierId,
    reason: "workspace access live fixture",
    source: "manual",
  });
});

afterAll(async () => {
  const scopeStrings = [
    `private:${owner}`,
    `private:${personGrantOwner}`,
    `private:${roleGrantOwner}`,
    `private:${groupGrantOwner}`,
    `group:${groupA}`,
    `group:${groupB}`,
    "organisers",
    "internal",
  ];
  const rows = await handle.db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(inArray(workspaces.scope, scopeStrings));
  if (rows.length > 0) {
    await handle.db.delete(scopeGrants).where(
      inArray(
        scopeGrants.resourceId,
        rows.map((r) => r.id),
      ),
    );
  }
  await handle.db
    .delete(workspaces)
    .where(inArray(workspaces.scope, scopeStrings));
  // `role_grants` and `role_tiers` both cascade from the organization.
  await handle.db
    .delete(organizations)
    .where(eq(organizations.id, organizationId));
  await handle.db
    .delete(contacts)
    .where(
      inArray(contacts.jid, [
        owner,
        other,
        roleHolder,
        personGrantOwner,
        roleGrantOwner,
        groupGrantOwner,
      ]),
    );
  await handle.close();
});

describe("canAccessWorkspace — base scope, no grants (live)", () => {
  it("private: owner only, in their own DM", async () => {
    const scope: ResourceScope = { kind: "private", ownerJid: owner };
    expect(
      await canAccessWorkspace(handle.db, asker(owner), dm(owner), scope),
    ).toBe(true);
    expect(
      await canAccessWorkspace(handle.db, asker(other), dm(other), scope),
    ).toBe(false);
  });

  it("private: never surfaces in a group, even for the owner", async () => {
    const scope: ResourceScope = { kind: "private", ownerJid: owner };
    expect(
      await canAccessWorkspace(handle.db, asker(owner), inGroup(groupA), scope),
    ).toBe(false);
  });

  it("group: current members only, and only inside that same group's turn", async () => {
    const scope: ResourceScope = { kind: "group", groupJid: groupA };
    const member = asker(other, { groupJids: new Set([groupA]) });
    expect(
      await canAccessWorkspace(handle.db, member, inGroup(groupA), scope),
    ).toBe(true);
    // A member may still be told about it from their own DM (narrowing).
    expect(await canAccessWorkspace(handle.db, member, dm(other), scope)).toBe(
      true,
    );
    // Never in a different group's turn (broadening to the wrong room).
    expect(
      await canAccessWorkspace(handle.db, member, inGroup(groupB), scope),
    ).toBe(false);

    const nonMember = asker(other);
    expect(
      await canAccessWorkspace(handle.db, nonMember, inGroup(groupA), scope),
    ).toBe(false);
  });

  it("organisers: gated on isOrganiser, checked fresh each call", async () => {
    const scope: ResourceScope = { kind: "organisers" };
    expect(
      await canAccessWorkspace(
        handle.db,
        asker(owner, { isOrganiser: true }),
        dm(owner),
        scope,
      ),
    ).toBe(true);
    expect(
      await canAccessWorkspace(handle.db, asker(owner), dm(owner), scope),
    ).toBe(false);
  });

  it("internal: nobody, not even an organiser in their own DM", async () => {
    const scope: ResourceScope = { kind: "internal" };
    expect(
      await canAccessWorkspace(
        handle.db,
        asker(owner, { isOrganiser: true }),
        dm(owner),
        scope,
      ),
    ).toBe(false);
  });
});

describe("canAccessWorkspace — grant widening (live)", () => {
  it("a person grant admits exactly that person, in their own DM only", async () => {
    const scope: ResourceScope = {
      kind: "private",
      ownerJid: personGrantOwner,
    };
    const workspaceId = await getOrCreateWorkspaceId(handle.db, scope);

    expect(
      await canAccessWorkspace(handle.db, asker(other), dm(other), scope),
    ).toBe(false);

    await insertGrant(handle.db, {
      resourceKind: "workspace",
      resourceId: workspaceId,
      subject: { kind: "person", jid: other },
      grantedByJid: personGrantOwner,
      reason: "live test",
    });

    expect(
      await canAccessWorkspace(handle.db, asker(other), dm(other), scope),
    ).toBe(true);
    // Entitled, but still not speakable in a group unrelated to this grant.
    expect(
      await canAccessWorkspace(handle.db, asker(other), inGroup(groupA), scope),
    ).toBe(false);
  });

  it("a role grant admits every current holder of that role", async () => {
    const scope: ResourceScope = { kind: "private", ownerJid: roleGrantOwner };
    const workspaceId = await getOrCreateWorkspaceId(handle.db, scope);

    const holder = asker(roleHolder, { roleTierIds: new Set([coreTierId]) });
    expect(
      await canAccessWorkspace(handle.db, holder, dm(roleHolder), scope),
    ).toBe(false);

    await insertGrant(handle.db, {
      resourceKind: "workspace",
      resourceId: workspaceId,
      subject: { kind: "role", roleTierId: coreTierId },
      grantedByJid: roleGrantOwner,
      reason: "live test",
    });

    expect(
      await canAccessWorkspace(handle.db, holder, dm(roleHolder), scope),
    ).toBe(true);
    // Someone who does not currently hold the tier gets nothing from it.
    const nonHolder = asker(other);
    expect(
      await canAccessWorkspace(handle.db, nonHolder, dm(other), scope),
    ).toBe(false);
  });

  it("a group grant makes a private workspace speakable in that group, for anyone in it", async () => {
    const scope: ResourceScope = { kind: "private", ownerJid: groupGrantOwner };
    const workspaceId = await getOrCreateWorkspaceId(handle.db, scope);

    const groupMember = asker(other, { groupJids: new Set([groupB]) });
    expect(
      await canAccessWorkspace(handle.db, groupMember, inGroup(groupB), scope),
    ).toBe(false);

    await insertGrant(handle.db, {
      resourceKind: "workspace",
      resourceId: workspaceId,
      subject: { kind: "group", groupJid: groupB },
      grantedByJid: groupGrantOwner,
      reason: "live test",
    });

    expect(
      await canAccessWorkspace(handle.db, groupMember, inGroup(groupB), scope),
    ).toBe(true);
    // Still not speakable in an unrelated group.
    const otherGroupMember = asker(other, { groupJids: new Set([groupA]) });
    expect(
      await canAccessWorkspace(
        handle.db,
        otherGroupMember,
        inGroup(groupA),
        scope,
      ),
    ).toBe(false);
  });

  it("no grant can expose an internal workspace", async () => {
    const scope: ResourceScope = { kind: "internal" };
    const workspaceId = await getOrCreateWorkspaceId(handle.db, scope);

    await insertGrant(handle.db, {
      resourceKind: "workspace",
      resourceId: workspaceId,
      subject: { kind: "person", jid: other },
      grantedByJid: owner,
      reason: "live test",
    });

    expect(
      await canAccessWorkspace(handle.db, asker(other), dm(other), scope),
    ).toBe(false);
  });
});

describe("canAccessWorkspace — idempotent workspace row across all scope kinds (live)", () => {
  it("resolves the same workspace id on repeated calls for every scope kind", async () => {
    for (const scope of allScopes) {
      const first = await getOrCreateWorkspaceId(handle.db, scope);
      const second = await getOrCreateWorkspaceId(handle.db, scope);
      expect(second).toBe(first);
    }
  });
});
