/**
 * Which build of this code is actually running.
 *
 * Added 2026-08-20 because nothing anywhere reported it, and that turned a
 * five-minute question into a long one. A read-receipt bug was reported as
 * still happening five days after it had been fixed and merged; the fix was
 * demonstrably correct on `main`, and the only real question — *is the
 * running instance even on that commit?* — could not be answered from the
 * logs, the database, or the process. Anya deploys to a VM that is treated
 * as disposable (ADR 0004) and can also run locally under Docker or
 * bare metal, so "which commit is live" is a genuinely open question every
 * time, not a detail.
 *
 * Resolution order, deliberately:
 * 1. `ANYA_BUILD_SHA`, passed in by whatever deployed this. Authoritative
 *    when present, because it is the only source that survives a build that
 *    ships no `.git` directory — the Docker image case.
 * 2. `git rev-parse --short HEAD`, best-effort. Right for a bare-metal or
 *    VM checkout, where the repo genuinely is the deployment.
 * 3. `"unknown"`. Never a throw and never a guess: a wrong commit reported
 *    confidently is worse than no commit at all, since the whole point is
 *    to settle a question about drift.
 */
import { execFileSync } from "node:child_process";

export interface BuildInfo {
  /** Short commit sha, or `"unknown"`. */
  readonly sha: string;
  /** Where `sha` came from, so a reader knows how much to trust it. */
  readonly source: "env" | "git" | "unavailable";
}

/**
 * `configuredSha` comes from config (the only reader of `process.env` in this
 * codebase — hence a parameter rather than a lookup here).
 *
 * Deliberately no `package.json` version reported alongside the commit — but
 * the reason changed on 2026-08-21 and the old one no longer applies, so it is
 * restated rather than left to rot. It used to be "a static `0.1.0` that
 * nothing bumps, so it would distinguish nothing while implying it does."
 * Releases are versioned and tagged now (`v0.2.0` onward), so that is simply
 * untrue.
 *
 * What survives is the part that was always the real argument: the commit is
 * strictly more precise. A tag resolves to a commit, but a version does not
 * resolve to anything between releases — every build from the same tag to the
 * next one reports an identical version while being different code, which is
 * exactly the drift this module exists to settle. Reading the version out of a
 * bundled `dist/` also still means guessing at a path that moves; getting it in
 * honestly needs a build-time `define` plus a separate fallback for `tsx` runs.
 * Worth doing the day someone needs the version in a log line, not before.
 */
export function resolveBuildInfo(configuredSha: string | null): BuildInfo {
  if (configuredSha !== null && configuredSha.length > 0) {
    return { sha: configuredSha, source: "env" };
  }
  try {
    // `execFileSync`, not `exec`: no shell, so nothing here can be influenced
    // by a crafted environment. Bounded so a hung git can never delay boot.
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (sha.length > 0) return { sha, source: "git" };
  } catch {
    // No git, no repo, or a shallow/exported copy — all ordinary, not errors.
  }
  return { sha: "unknown", source: "unavailable" };
}
