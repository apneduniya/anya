import { describe, expect, it } from "vitest";
import {
  mcpServerNameOf,
  pipedreamConnectionIdOf,
  qualifyMcpTool,
  unqualifyMcpTool,
} from "./capabilities.js";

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
