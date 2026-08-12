import { describe, expect, it } from "vitest";
import { resolveSessionTools, unqualifyMcpTool } from "./capabilities.js";
import { NOTION_MCP_SERVER_NAME } from "../tools/notion/index.js";
import {
  readToolNames,
  writeToolNames,
} from "../tools/notion/tool-classification.js";

const NOTION = { token: "ntn_secret" };

describe("resolveSessionTools", () => {
  it("omits the Notion server entirely when neither Notion capability is held (layer 1)", () => {
    const result = resolveSessionTools(new Set(["ask_own_memory"]), NOTION);
    expect(result.mcpServers).toEqual({});
    expect(result.permittedTools).toEqual([]);
  });

  it("includes only read tool names when only ask_status is held", () => {
    const result = resolveSessionTools(new Set(["ask_status"]), NOTION);
    expect(Object.keys(result.mcpServers)).toEqual([NOTION_MCP_SERVER_NAME]);
    const writeQualified = writeToolNames().map(
      (n) => `mcp__${NOTION_MCP_SERVER_NAME}__${n}`,
    );
    for (const name of writeQualified) {
      expect(result.permittedTools).not.toContain(name);
    }
    expect(result.permittedTools.length).toBe(readToolNames().length);
  });

  it("includes both read and write tool names when notion_write is held", () => {
    const result = resolveSessionTools(new Set(["notion_write"]), NOTION);
    expect(result.permittedTools.length).toBe(
      readToolNames().length + writeToolNames().length,
    );
  });

  it("qualifies every tool name with the mcp__<server>__ prefix", () => {
    const result = resolveSessionTools(new Set(["ask_status"]), NOTION);
    for (const name of result.permittedTools) {
      expect(name.startsWith(`mcp__${NOTION_MCP_SERVER_NAME}__`)).toBe(true);
    }
  });

  it("omits the server when a Notion capability is held but no token is configured", () => {
    const result = resolveSessionTools(new Set(["notion_write"]), {
      token: "",
    });
    expect(result.mcpServers).toEqual({});
    expect(result.permittedTools).toEqual([]);
  });

  it("never includes Notion tools for capabilities unrelated to Notion", () => {
    const result = resolveSessionTools(
      new Set(["publish_social", "event_admin"]),
      NOTION,
    );
    expect(result.mcpServers).toEqual({});
  });
});

describe("unqualifyMcpTool", () => {
  it("strips the mcp__notion__ prefix", () => {
    expect(unqualifyMcpTool("mcp__notion__API-post-page")).toBe(
      "API-post-page",
    );
  });

  it("returns the input unchanged if it has no recognised prefix", () => {
    expect(unqualifyMcpTool("some_other_tool")).toBe("some_other_tool");
  });
});

describe("resolveSessionTools never pre-approves a write (ADR 0011 §3 layer 2/3)", () => {
  it("keeps every Notion write out of preApprovedTools while still permitting it", () => {
    const result = resolveSessionTools(new Set(["notion_write"]), NOTION);
    const writeQualified = writeToolNames().map(
      (n) => `mcp__${NOTION_MCP_SERVER_NAME}__${n}`,
    );

    // Permitted, so `permissions.ts`'s layer-2 re-check lets it through to the
    // gate rather than denying it outright...
    for (const name of writeQualified) {
      expect(result.permittedTools).toContain(name);
      // ...but never pre-approved, because `--allowedTools` means the Claude CLI
      // runs it *without* emitting a can_use_tool request, which skips the
      // confirmation gate entirely. Verified against
      // vendor/rocky-proxy/claude-cli/src/options.ts:50 and, empirically, by a
      // real share that wrote a grant with pending_confirmations left empty.
      expect(result.preApprovedTools).not.toContain(name);
    }
    expect(result.preApprovedTools.length).toBe(readToolNames().length);
  });

  it("pre-approves reads, since a read has nothing to confirm", () => {
    const result = resolveSessionTools(new Set(["ask_status"]), NOTION);
    expect([...result.preApprovedTools].sort()).toEqual(
      [...result.permittedTools].sort(),
    );
  });
});
