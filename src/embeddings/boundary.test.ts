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
 * Two files now, not one: `voice/openai/index.ts` (plan 0005 Phase 8) is a
 * second, independent OpenAI adapter, added 2026-08-14 for transcription —
 * the same "no vendor type crosses a module boundary" rule (AGENTS.md rule
 * 11) applies per-port, not as "OpenAI as a whole reduces to a single
 * caller." Each port still has exactly one file that may reach the vendor;
 * there are simply two ports that both happen to use OpenAI.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ALLOWED = new Set([
  "src/embeddings/openai/index.ts",
  "src/voice/openai/index.ts",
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
