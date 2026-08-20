import { describe, expect, it } from "vitest";
import { resolveBuildInfo } from "./build-info.js";

describe("resolveBuildInfo", () => {
  it("prefers a configured sha, and says it came from the environment", () => {
    // Authoritative when present: it is the only source that survives a build
    // shipping no `.git` at all, which is the Docker case.
    expect(resolveBuildInfo("abc1234")).toEqual({
      sha: "abc1234",
      source: "env",
    });
  });

  it("treats an empty configured sha as absent rather than as a real value", () => {
    // An empty env var is the shape a deploy script produces when its own
    // `git rev-parse` failed — reporting "" as the running commit would be
    // worse than falling through, since the whole point is answering a
    // question about drift.
    const info = resolveBuildInfo("");
    expect(info.source).not.toBe("env");
    expect(info.sha).not.toBe("");
  });

  it("falls back to the repo's own HEAD when nothing was configured", () => {
    // These tests run inside a real git checkout, so this exercises the git
    // branch for real rather than mocking `execFileSync`.
    const info = resolveBuildInfo(null);
    expect(info.source).toBe("git");
    expect(info.sha).toMatch(/^[0-9a-f]{7,}$/);
  });

  it("never throws and never guesses", () => {
    // The contract that matters at boot: whatever happens, this returns.
    const info = resolveBuildInfo(null);
    expect(["env", "git", "unavailable"]).toContain(info.source);
    expect(info.sha.length).toBeGreaterThan(0);
    if (info.source === "unavailable") expect(info.sha).toBe("unknown");
  });
});
