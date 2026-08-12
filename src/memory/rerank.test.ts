import { describe, expect, it } from "vitest";
import { createLogger } from "../lib/logger.js";
import { rerankSimilarMatches } from "./rerank.js";
import { toJid } from "../transport/jid.js";
import type { MemoryMatchStrength, MemoryRow } from "./types.js";

const silent = { log: createLogger({ level: "silent", pretty: false }) };
const noKey = { apiKey: "", model: "claude-haiku-4-5" };

function row(id: string, strength: MemoryMatchStrength): MemoryRow {
  return {
    id,
    subjectJid: toJid("919876500001@s.whatsapp.net"),
    scope: "group",
    scopeGroupJid: toJid("120363000000000001@g.us"),
    kind: "fact",
    content: `content ${id}`,
    sourceMessageId: "src",
    authoredByJid: toJid("919876500001@s.whatsapp.net"),
    observedAt: new Date("2026-08-12T00:00:00Z"),
    validFrom: new Date("2026-08-12T00:00:00Z"),
    validTo: null,
    supersededBy: null,
    confidence: 1,
    forgottenReason: null,
    matchStrength: strength,
  };
}

describe("rerankSimilarMatches", () => {
  it("makes no call when every row is an exact match", async () => {
    // The cost property: a keyword hit needs no adjudication, so the common
    // case is free. An empty apiKey would mark `degraded` if a call were
    // attempted — it isn't, so degraded stays false.
    const rows = [row("a", "exact"), row("b", "exact")];
    const result = await rerankSimilarMatches(noKey, silent, "anything", rows);
    expect(result).toEqual({ rows, rejected: 0, degraded: false });
  });

  it("makes no call when there are no rows at all", async () => {
    const result = await rerankSimilarMatches(noKey, silent, "anything", []);
    expect(result.degraded).toBe(false);
    expect(result.rows).toEqual([]);
  });

  it("makes no call for a blank question", async () => {
    const rows = [row("a", "similar")];
    const result = await rerankSimilarMatches(noKey, silent, "   ", rows);
    expect(result).toEqual({ rows, rejected: 0, degraded: false });
  });

  it("fails OPEN when there is no key — similar rows survive, flagged degraded", async () => {
    // Opposite of the confirmation gate on purpose: failing closed here would
    // lose recall to an API blip, while the rows it keeps still carry their
    // `match: similar` warning into the prompt.
    const rows = [row("a", "similar"), row("b", "exact")];
    const result = await rerankSimilarMatches(
      noKey,
      silent,
      "a question",
      rows,
    );
    expect(result.rows).toEqual(rows);
    expect(result.rejected).toBe(0);
    expect(result.degraded).toBe(true);
  });
});
