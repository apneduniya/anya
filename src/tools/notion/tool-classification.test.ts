import { describe, expect, it } from "vitest";
import {
  classifyTool,
  readToolNames,
  REVIEWED_NOTION_TOOL_NAMES,
  writeToolNames,
} from "./tool-classification.js";

describe("classifyTool", () => {
  it("classifies every reviewed read tool as read", () => {
    for (const name of readToolNames()) {
      expect(classifyTool(name), name).toBe("read");
    }
  });

  it("classifies every reviewed write/mutating tool as write", () => {
    for (const name of writeToolNames()) {
      expect(classifyTool(name), name).toBe("write");
    }
  });

  it("classifies specific known-mutating tools as write (spot check)", () => {
    expect(classifyTool("API-post-page")).toBe("write");
    expect(classifyTool("API-delete-a-block")).toBe("write");
    expect(classifyTool("API-move-page")).toBe("write");
  });

  it("classifies specific known-read-only tools as read (spot check)", () => {
    expect(classifyTool("API-retrieve-a-page")).toBe("read");
    expect(classifyTool("API-post-search")).toBe("read");
    expect(classifyTool("API-query-data-source")).toBe("read");
  });

  it("fails safe: an unreviewed/unknown tool name defaults to write, never read", () => {
    expect(classifyTool("some-tool-nobody-has-reviewed")).toBe("write");
    expect(classifyTool("API-retrieve-a-page-v2")).toBe("write");
    expect(classifyTool("")).toBe("write");
  });

  it("has reviewed every name it exposes via readToolNames/writeToolNames — no overlap, full coverage", () => {
    const reads = new Set(readToolNames());
    const writes = new Set(writeToolNames());
    expect(reads.size + writes.size).toBe(REVIEWED_NOTION_TOOL_NAMES.length);
    for (const name of reads) expect(writes.has(name)).toBe(false);
  });
});
