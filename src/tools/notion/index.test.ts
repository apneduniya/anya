import { describe, expect, it } from "vitest";
import { buildNotionMcpServerConfig } from "./index.js";

describe("buildNotionMcpServerConfig", () => {
  it("builds a stdio server config with the token in env", () => {
    const config = buildNotionMcpServerConfig({ token: "ntn_secret" });
    expect(config).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "@notionhq/notion-mcp-server"],
      env: { NOTION_TOKEN: "ntn_secret" },
    });
  });

  it("returns undefined when no token is configured — never a server that would fail to connect", () => {
    expect(buildNotionMcpServerConfig({ token: "" })).toBeUndefined();
  });
});
