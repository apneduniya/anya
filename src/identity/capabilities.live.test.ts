/**
 * Exercises `resolveCapabilities` against a real Postgres — the domain-scoping
 * union and the revoked-grant exclusion aren't meaningfully testable against a
 * mock of drizzle's join. Needs `DATABASE_URL`; run manually via
 * `pnpm test:live`, never in the default `pnpm test` run.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  contacts,
  domains,
  organizations,
  roleGrants,
  roleTiers,
} from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import { resolveCapabilities } from "./capabilities.js";

const config = loadConfig();
let handle: DbHandle;

/** No non-null assertions (agents/conventions/typescript.md) — fail loudly with context instead. */
function assertDefined<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected ${what} to be defined`);
  return value;
}

let orgId: string;
let web3DomainId: string;
let designDomainId: string;
const topLeadJid = toJid("919876500010@s.whatsapp.net");
const web3LeadJid = toJid("919876500011@s.whatsapp.net");
const revokedJid = toJid("919876500012@s.whatsapp.net");

beforeAll(async () => {
  handle = connect(config.databaseUrl);

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: "capabilities-live-test", name: "Capabilities Live Test" })
    .returning();
  orgId = assertDefined(org, "inserted organization").id;

  const [web3, design] = await handle.db
    .insert(domains)
    .values([
      { organizationId: orgId, slug: "web3", name: "Web3" },
      { organizationId: orgId, slug: "design", name: "Design" },
    ])
    .returning();
  web3DomainId = assertDefined(web3, "inserted web3 domain").id;
  designDomainId = assertDefined(design, "inserted design domain").id;

  const [topLeadTier, domainLeadTier] = await handle.db
    .insert(roleTiers)
    .values([
      {
        organizationId: orgId,
        slug: "top_lead",
        name: "Top Lead",
        capabilities: {
          publish_social: true,
          event_admin: true,
          ask_status: true,
        },
      },
      {
        organizationId: orgId,
        slug: "domain_lead",
        name: "Domain Lead",
        capabilities: {
          notion_write: true,
          ask_status: true,
          unknown_future_key: true,
        },
      },
    ])
    .returning();
  const topLeadTierId = assertDefined(topLeadTier, "inserted top_lead tier").id;
  const domainLeadTierId = assertDefined(
    domainLeadTier,
    "inserted domain_lead tier",
  ).id;

  await handle.db
    .insert(contacts)
    .values([{ jid: topLeadJid }, { jid: web3LeadJid }, { jid: revokedJid }]);

  await handle.db.insert(roleGrants).values([
    {
      organizationId: orgId,
      contactJid: topLeadJid,
      domainId: null,
      roleTierId: topLeadTierId,
    },
    {
      organizationId: orgId,
      contactJid: web3LeadJid,
      domainId: web3DomainId,
      roleTierId: domainLeadTierId,
    },
    {
      organizationId: orgId,
      contactJid: revokedJid,
      domainId: null,
      roleTierId: topLeadTierId,
      revokedAt: new Date(),
    },
  ]);
});

afterAll(async () => {
  await handle.db.delete(organizations).where(eq(organizations.id, orgId)); // cascades everything
  for (const jid of [topLeadJid, web3LeadJid, revokedJid]) {
    await handle.db.delete(contacts).where(eq(contacts.jid, jid));
  }
  await handle.close();
});

describe("resolveCapabilities (live)", () => {
  it("grants org-wide capabilities regardless of domain context", async () => {
    const caps = await resolveCapabilities(
      handle.db,
      orgId,
      topLeadJid,
      web3DomainId,
    );
    expect(caps.has("publish_social")).toBe(true);
    expect(caps.has("event_admin")).toBe(true);
  });

  it("does not leak a domain-scoped grant into a different domain's context", async () => {
    const caps = await resolveCapabilities(
      handle.db,
      orgId,
      web3LeadJid,
      designDomainId,
    );
    expect(caps.has("notion_write")).toBe(false);
  });

  it("applies a domain-scoped grant when the matching domain is asked about", async () => {
    const caps = await resolveCapabilities(
      handle.db,
      orgId,
      web3LeadJid,
      web3DomainId,
    );
    expect(caps.has("notion_write")).toBe(true);
  });

  it("excludes a domain-scoped grant entirely when no domain context is given", async () => {
    const caps = await resolveCapabilities(handle.db, orgId, web3LeadJid);
    expect(caps.has("notion_write")).toBe(false);
  });

  it("drops an unrecognised capability key rather than including it", async () => {
    const caps = await resolveCapabilities(
      handle.db,
      orgId,
      web3LeadJid,
      web3DomainId,
    );
    expect(Array.from(caps)).not.toContain("unknown_future_key");
  });

  it("excludes a revoked grant entirely", async () => {
    const caps = await resolveCapabilities(handle.db, orgId, revokedJid);
    expect(caps.size).toBe(0);
  });

  it("returns an empty set for a contact with no grants at all", async () => {
    const caps = await resolveCapabilities(
      handle.db,
      orgId,
      toJid("919999999999@s.whatsapp.net"),
    );
    expect(caps.size).toBe(0);
  });
});
