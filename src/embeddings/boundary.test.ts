/**
 * An architectural guard, like `scope/no-creator-override.test.ts`.
 *
 * `.oxlintrc.json` enforces vendor boundaries via `no-restricted-imports`, but
 * these adapters deliberately use `fetch` rather than the `openai` package —
 * one POST with a few fields does not justify a dependency — so there is no
 * import for that rule to catch. The boundary each port's own ADR promises
 * (ADR 0014 for embeddings; plan 0005 Phase 8 for voice transcription)
 * therefore needs enforcing on the endpoint itself.
 *
 * Three files now: `voice/openai/index.ts` (plan 0005 Phase 8) is a second,
 * independent OpenAI adapter, added 2026-08-14 for transcription, and
 * `lib/openai-classifier.ts` (added 2026-08-15) is a third, for the cheap
 * classifiers (confirmation, memory extraction/rerank, relevance) — moved
 * off Anthropic when that account's card was declined. The same "no vendor
 * type crosses a module boundary" rule (AGENTS.md rule 11) applies per-port,
 * not as "OpenAI as a whole reduces to a single caller." Each port still has
 * exactly one file that may reach the vendor; there are simply three ports
 * that all happen to use OpenAI. `agent/classifier-readiness.ts` deliberately
 * does NOT appear below — its boot probe calls through
 * `lib/openai-classifier.ts`'s own `probeOpenAiClassifier` rather than
 * hitting the endpoint a second time, so the classifier port still has
 * exactly one caller of the raw URL.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ALLOWED = new Set([
  "src/embeddings/openai/index.ts",
  "src/voice/openai/index.ts",
  "src/lib/openai-classifier.ts",
]);

async function tsFilesIn(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await tsFilesIn(full)));
    else if (e.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("OpenAI is reached from exactly one file per port", () => {
  it("no source outside a known adapter mentions the OpenAI endpoint", async () => {
    const offenders: string[] = [];
    for (const file of await tsFilesIn("src")) {
      if (ALLOWED.has(file) || file.endsWith("boundary.test.ts")) continue;
      if ((await readFile(file, "utf8")).includes("api.openai.com")) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
