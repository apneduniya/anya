/**
 * The provider-selection decision, tested through the injected probe seam —
 * the real one shells out to the `claude` binary, which a unit test can
 * neither install nor log out of.
 *
 * This exists because the shipped version of this logic was inert: it probed
 * only `auth.status()`, which answers `true` straight from
 * `process.env.ANTHROPIC_API_KEY` before ever looking for the binary. Since
 * every entry point runs with `--env-file=.env`, any machine with a key
 * resolved to `claude-cli` — including machines with no `claude` installed,
 * which then failed to spawn on every single turn — and the `claude` branch
 * below was unreachable code that no test would ever have reached either.
 */
import { describe, expect, it } from "vitest";
import { createLogger } from "../../lib/logger.js";
import {
  NoUsableClaudeProviderError,
  resolveDefaultProvider,
} from "./index.js";

const log = createLogger({ level: "silent", pretty: false });

const cliUsable = async () => true;
const cliUnusable = async () => false;

describe("resolveDefaultProvider", () => {
  it("prefers the CLI when the device has a usable one", async () => {
    expect(await resolveDefaultProvider("", log, null, cliUsable)).toBe(
      "claude-cli",
    );
  });

  it("still prefers the CLI when an API key is also configured", async () => {
    expect(await resolveDefaultProvider("sk-key", log, null, cliUsable)).toBe(
      "claude-cli",
    );
  });

  // The case the old probe got wrong, and the whole reason this function
  // exists: a valid key and no usable CLI must reach the direct-API provider,
  // not try to spawn a binary that isn't there.
  it("falls back to the direct API provider when the CLI is unusable but a key is set", async () => {
    expect(
      await resolveDefaultProvider("sk-key", log, null, cliUnusable),
    ).toBe("claude");
  });

  it("fails loudly at boot when neither path is available", async () => {
    await expect(
      resolveDefaultProvider("", log, null, cliUnusable),
    ).rejects.toBeInstanceOf(NoUsableClaudeProviderError);
  });
});
