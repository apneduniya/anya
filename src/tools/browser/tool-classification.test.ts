import { describe, expect, it } from "vitest";
import { toJid } from "../../transport/jid.js";
import { classifyBrowserTool } from "./tool-classification.js";

const owner = toJid("919876500171@s.whatsapp.net");
const group = toJid("120363000000000171@g.us");

describe("classifyBrowserTool", () => {
  it("private scope: read-only tools are read", () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    expect(classifyBrowserTool("navigate", scope)).toBe("read");
    expect(classifyBrowserTool("read_page", scope)).toBe("read");
    expect(classifyBrowserTool("screenshot", scope)).toBe("read");
    expect(classifyBrowserTool("scroll", scope)).toBe("read");
    expect(classifyBrowserTool("wait_for", scope)).toBe("read");
    expect(classifyBrowserTool("go_back", scope)).toBe("read");
    expect(classifyBrowserTool("go_forward", scope)).toBe("read");
    expect(classifyBrowserTool("hover", scope)).toBe("read");
    expect(classifyBrowserTool("list_tabs", scope)).toBe("read");
    expect(classifyBrowserTool("switch_tab", scope)).toBe("read");
  });

  it("private scope: state-changing tools are write", () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    expect(classifyBrowserTool("click", scope)).toBe("write");
    expect(classifyBrowserTool("type_text", scope)).toBe("write");
    expect(classifyBrowserTool("press_key", scope)).toBe("write");
    expect(classifyBrowserTool("select_option", scope)).toBe("write");
    expect(classifyBrowserTool("upload_file", scope)).toBe("write");
    expect(classifyBrowserTool("new_tab", scope)).toBe("write");
    expect(classifyBrowserTool("close_tab", scope)).toBe("write");
    expect(classifyBrowserTool("clear_browser_session", scope)).toBe("write");
  });

  it("evaluate_js is unconditionally write, even in a private scope", () => {
    const scope = { kind: "private" as const, ownerJid: owner };
    expect(classifyBrowserTool("evaluate_js", scope)).toBe("write");
  });

  it("group scope: every tool is write, including bare reads", () => {
    const scope = { kind: "group" as const, groupJid: group };
    expect(classifyBrowserTool("navigate", scope)).toBe("write");
    expect(classifyBrowserTool("read_page", scope)).toBe("write");
    expect(classifyBrowserTool("click", scope)).toBe("write");
    expect(classifyBrowserTool("list_tabs", scope)).toBe("write");
    expect(classifyBrowserTool("evaluate_js", scope)).toBe("write");
  });

  it("an unreachable scope kind (organisers/internal) fails safe to write", () => {
    expect(classifyBrowserTool("navigate", { kind: "organisers" })).toBe(
      "write",
    );
    expect(classifyBrowserTool("navigate", { kind: "internal" })).toBe("write");
  });

  it("save_page_text is a write even in a private scope — it writes a real file", () => {
    // It is not in READ_TOOLS, so this is the fail-safe default doing its
    // job rather than an explicit entry. Pinned anyway: the whole point of
    // this tool is that it puts page content on disk, so a future edit that
    // "helpfully" moved it into the read list — it is, after all, reading a
    // page — would silently drop it into preApprovedTools and let a turn
    // write files with no confirmation.
    const privateScope = { kind: "private" as const, ownerJid: owner };
    expect(classifyBrowserTool("save_page_text", privateScope)).toBe("write");
    expect(
      classifyBrowserTool("save_page_text", {
        kind: "group" as const,
        groupJid: group,
      }),
    ).toBe("write");
  });

  it("an unclassified tool name fails closed to write, even in a private scope", () => {
    // Matches tools/memory/tool-classification.ts's own documented lesson: a
    // read-list-implied-by-omission would let a future, unreviewed tool land
    // in preApprovedTools by accident. An explicit READ_TOOLS allowlist with
    // "write" as the fallback is what actually fails closed.
    const privateScope = { kind: "private" as const, ownerJid: owner };
    expect(classifyBrowserTool("some_future_tool", privateScope)).toBe("write");
  });
});
