/**
 * An architectural guard, like `scope/no-creator-override.test.ts`.
 *
 * `.oxlintrc.json` enforces vendor boundaries via `no-restricted-imports`, but
 * this adapter deliberately uses `fetch` rather than the `openai` package — one
 * POST with three fields does not justify a dependency — so there is no import
 * for that rule to catch. The boundary ADR 0014 promises ("the only place
 * OpenAI is called") therefore needs enforcing on the endpoint itself.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ALLOWED = "src/embeddings/openai/index.ts";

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

describe("OpenAI is reached from exactly one file", () => {
  it("no source outside the adapter mentions the OpenAI endpoint", async () => {
    const offenders: string[] = [];
    for (const file of await tsFilesIn("src")) {
      if (file === ALLOWED || file.endsWith("boundary.test.ts")) continue;
      if ((await readFile(file, "utf8")).includes("api.openai.com")) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
