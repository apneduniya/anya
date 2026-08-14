import { describe, expect, it } from "vitest";
import {
  mcpServerNameOf,
  pipedreamConnectionIdOf,
  qualifyMcpTool,
  resolvePipedreamSessionTools,
  unqualifyMcpTool,
  type PipedreamConnectionData,
} from "./capabilities.js";
import type { Asker, TurnScope } from "../scope/types.js";

const dm = (peerJid: string): TurnScope => ({
  kind: "dm",
  peerJid: peerJid as Asker["jid"],
});
const inGroup = (groupJid: string): TurnScope => ({
  kind: "group",
  groupJid: groupJid as Asker["jid"],
  configured: true,
});

function asker(overrides: Partial<Asker> = {}): Asker {
  return {
    jid: "asker@s.whatsapp.net" as Asker["jid"],
    isOrganiser: false,
    groupJids: new Set(),
    roleTierIds: new Set(),
    ...overrides,
  };
}

function connection(
  overrides: Partial<PipedreamConnectionData> = {},
): PipedreamConnectionData {
  return {
    connectionId: "11111111-1111-1111-1111-111111111111",
    appSlug: "notion",
    connectorJid: "connector@s.whatsapp.net" as Asker["jid"],
    scopes: [],
    tools: [{ toolName: "list_pages", annotations: null }],
    ...overrides,
  };
}

// Never actually invoked in a test that omits every server (layer 1), and
// otherwise returns a recognisable placeholder — real `McpServerConfig`
// construction is `tools/pipedream/index.ts`'s own concern, verified there.
const fakeBuilder = (target: { appSlug: string; externalUserId: string }) => ({
  type: "http" as const,
  url: `fake://${target.appSlug}/${target.externalUserId}`,
});

describe("resolvePipedreamSessionTools", () => {
  it("omits a connection with zero visible tools entirely (layer 1)", () => {
    // Nobody has set a scope, so the hardcoded floor applies: owner-only.
    // The asker here is not the connector, so nothing is visible.
    const result = resolvePipedreamSessionTools(
      [
        connection({
          connectorJid: "someone-else@s.whatsapp.net" as Asker["jid"],
        }),
      ],
      asker(),
      dm("asker@s.whatsapp.net"),
      fakeBuilder,
    );
    expect(result.mcpServers).toEqual({});
    expect(result.permittedTools).toEqual([]);
    expect(result.preApprovedTools).toEqual([]);
  });

  it("mounts a connection for its own connector with no scope row set (owner-only default)", () => {
    const connectorJid = "asker@s.whatsapp.net" as Asker["jid"];
    const result = resolvePipedreamSessionTools(
      [connection({ connectorJid })],
      asker({ jid: connectorJid }),
      dm(connectorJid),
      fakeBuilder,
    );
    expect(Object.keys(result.mcpServers)).toHaveLength(1);
    expect(result.permittedTools).toHaveLength(1);
  });

  it("widens visibility to a group when a classification default names one", () => {
    const groupJid = "120363000000000001@g.us";
    const conn = connection({
      connectorJid: "org-lead@s.whatsapp.net" as Asker["jid"],
      scopes: [
        { classification: "read", toolName: null, scope: `group:${groupJid}` },
      ],
      tools: [
        {
          toolName: "list_pages",
          annotations: {
            readOnlyHint: true,
            destructiveHint: null,
            idempotentHint: null,
          },
        },
      ],
    });

    // A member of that group, asking from inside it: visible.
    const member = asker({ groupJids: new Set([groupJid as Asker["jid"]]) });
    const inRoom = resolvePipedreamSessionTools(
      [conn],
      member,
      inGroup(groupJid),
      fakeBuilder,
    );
    expect(inRoom.permittedTools).toHaveLength(1);

    // The same member, asking in their own DM: still visible.
    // `roomAllows` treats a DM as the narrowest possible room — "anything
    // entitled may be repeated there" is `scope/visible.ts`'s own stated rule
    // for exactly this reason, and `archive/repository.ts` already relies on
    // it for the same shape of question about messages.
    const inDm = resolvePipedreamSessionTools(
      [conn],
      member,
      dm(member.jid),
      fakeBuilder,
    );
    expect(inDm.permittedTools).toHaveLength(1);

    // Someone not in the group at all: denied outright (entitlement fails).
    const outsider = asker({ jid: "outsider@s.whatsapp.net" as Asker["jid"] });
    const outsiderResult = resolvePipedreamSessionTools(
      [conn],
      outsider,
      inGroup(groupJid),
      fakeBuilder,
    );
    expect(outsiderResult.mcpServers).toEqual({});
  });

  it("splits read from write into permittedTools vs preApprovedTools", () => {
    const connectorJid = "asker@s.whatsapp.net" as Asker["jid"];
    const conn = connection({
      connectorJid,
      tools: [
        {
          toolName: "list_pages",
          annotations: {
            readOnlyHint: true,
            destructiveHint: null,
            idempotentHint: null,
          },
        },
        {
          toolName: "delete_page",
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: null,
          },
        },
      ],
    });
    const result = resolvePipedreamSessionTools(
      [conn],
      asker({ jid: connectorJid }),
      dm(connectorJid),
      fakeBuilder,
    );
    expect(result.permittedTools).toHaveLength(2);
    // Only the read is pre-approved — a write must never be, or the CLI's
    // own --allowedTools would pre-approve it and skip the confirmation gate
    // entirely (the exact hole ADR 0011 §3's split was built to close).
    const serverName = Object.keys(result.mcpServers)[0];
    expect(result.preApprovedTools).toEqual([
      qualifyMcpTool(serverName ?? "", "list_pages"),
    ]);
  });

  it("mounts two connections of the same app as two distinct servers (edge case 9)", () => {
    const connectorJid = "asker@s.whatsapp.net" as Asker["jid"];
    const personal = connection({
      connectionId: "11111111-1111-1111-1111-111111111111",
      connectorJid,
    });
    const shared = connection({
      connectionId: "22222222-2222-2222-2222-222222222222",
      connectorJid: "org-lead@s.whatsapp.net" as Asker["jid"],
      // Annotated as a read: with `annotations: null` (this file's default
      // fixture), `classifyPipedreamTool` falls to its safe "write" default,
      // which would never match a `classification: "read"` scope row below —
      // silently falling through to the *connection's own* owner-only default
      // (its connector, not this asker) and making the test pass for the
      // wrong reason. Found by running this test, not by reading it.
      tools: [
        {
          toolName: "list_pages",
          annotations: {
            readOnlyHint: true,
            destructiveHint: null,
            idempotentHint: null,
          },
        },
      ],
      scopes: [
        {
          classification: "read",
          toolName: null,
          scope: `private:${connectorJid}`,
        },
      ],
    });
    const result = resolvePipedreamSessionTools(
      [personal, shared],
      asker({ jid: connectorJid }),
      dm(connectorJid),
      fakeBuilder,
    );
    // Both visible to this asker, and never collapsed into one server name —
    // the model, not code, then decides which underlying account a request
    // like "send an email" reaches for, which is safe precisely because both
    // were already independently authorised before either was mounted.
    expect(Object.keys(result.mcpServers)).toHaveLength(2);
  });

  it("refuses a scope with no human audience at all, even if a row somehow names one", () => {
    // Defence in depth: scope-setting refuses `internal` already
    // (`isShareableConnectionScope`), so this proves the second check here
    // holds even if that upstream refusal is ever bypassed. A tool-name
    // override is used rather than a classification default, and the
    // connector is deliberately not the asker — both so the owner-only
    // fallback cannot accidentally admit the tool for an unrelated reason and
    // mask a broken refusal.
    const askerJid = "asker@s.whatsapp.net" as Asker["jid"];
    const conn = connection({
      connectorJid: "someone-else@s.whatsapp.net" as Asker["jid"],
      scopes: [
        { classification: null, toolName: "list_pages", scope: "internal" },
      ],
    });
    const result = resolvePipedreamSessionTools(
      [conn],
      asker({ jid: askerJid }),
      dm(askerJid),
      fakeBuilder,
    );
    expect(result.mcpServers).toEqual({});
  });
});

describe("mcpServerNameOf / unqualifyMcpTool / pipedreamConnectionIdOf", () => {
  it("recognises a Pipedream server by prefix, not by a fixed list", () => {
    const name = qualifyMcpTool("pipedream_abc123", "list_pages");
    expect(mcpServerNameOf(name)).toBe("pipedream_abc123");
    expect(unqualifyMcpTool(name)).toBe("list_pages");
    expect(pipedreamConnectionIdOf(name)).toBe("abc123");
  });

  it("returns null for a Pipedream connection id from a non-Pipedream tool", () => {
    expect(pipedreamConnectionIdOf("mcp__memory__whatdoyouknow")).toBeNull();
  });

  it("returns the input unchanged if it has no recognised prefix", () => {
    expect(unqualifyMcpTool("some_other_tool")).toBe("some_other_tool");
  });
});
