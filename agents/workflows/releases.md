# Releases

There was no convention here until 2026-08-21 — `package.json` had sat at `0.1.0` since the
project's first commit, with zero git tags, and the only "which build is running" answer was the
commit sha `lib/build-info.ts` reports. That's still the *runtime* answer, and this doc doesn't
change it. What was missing was a marker for "this is a checkpoint," for a human tracking the
project's own history — this repo has never published a package, and `package.json`'s `"private":
true` means it never will, so nothing here is semver-for-a-library.

## What a version number means here

Not what semver's own spec assumes. There is no public API to break, no downstream consumer to
warn — ADR 0008's whole model is one self-deployed Anya per organization, and the deployed unit is
"the whole repo at a commit," not an installable package with a surface. So:

- **A version bump is a checkpoint marker for humans, not a compatibility contract for machines.**
  Bump when a deploy represents something worth being able to point at later — "this is what
  shipped before/after X" — not on a cadence, and not on every merge to `main`.
- **MINOR** (`0.x.0`) for a checkpoint that adds real capability or fixes something
  operationally significant — the shape most bumps here will take pre-1.0. `v0.2.0` covered
  everything since `0.1.0`: the scope model, Pipedream as the integration broker, standing
  automations, workspaces, the browser primitive, the credential broker, voice transcription,
  recall/roster, the chat/memory viewer, and the leader-election fix for the 2026-08-21 outage —
  eight weeks of work compressed into one number because nothing had marked a checkpoint before.
- **PATCH** (`0.1.x`) for a single, isolated fix deployed on its own, worth being able to name
  separately from the release around it — not required for every hotfix; use judgement.
- **MAJOR** (`1.0.0`) is not yet a meaningful line to draw. Reserve it for an actual "this is a
  production-ready release" decision, which is an operator call, not something to bump because a
  change felt big.

## Mechanics

1. Bump `package.json`'s `version` field. This is the only file that changes for the bump itself —
   don't wire the version into any runtime log line (see "Why the running process still doesn't
   report it" below).
2. Commit with a message that names what's included since the last tag, in this project's usual
   style (why, not just what — see `agents/conventions/typescript.md`'s commit guidance if that's
   unfamiliar).
3. Tag it, annotated (`git tag -a vX.Y.Z -m "..."`), not a lightweight tag — the message is where a
   `git describe` or a `git tag -l -n` reader gets the summary without opening GitHub.
4. Push the commit and the tag: `git push origin main && git push origin vX.Y.Z`.
5. `gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` — GitHub Releases is this project's
   changelog. There is no separate `CHANGELOG.md` and none should be added: the tag's own
   annotation and the release notes already carry the summary, and a second file saying the same
   thing is one more place for the two to drift apart.

## Why the running process still doesn't report the version

`lib/build-info.ts` reports the commit sha at boot, deliberately never the `package.json` version,
and that stays correct after this doc exists. The reasoning: a tag resolves to exactly one commit;
a version does not resolve to anything *between* releases — every build made after `v0.2.0` and
before whatever tag comes next reports the identical version while being different code, which is
precisely the drift that module exists to catch. The version is a marker for *looking back*
through history; the commit sha is the answer for *what is running right now*. Getting the version
into a log line as well would need a build-time `define` plus a separate fallback for `tsx` runs
(no bundling step) — worth doing the day something actually needs it, not speculatively here.

## Who decides to cut one

Any agent or contributor can *propose* a release the same way any PR gets proposed — but cutting
one (bumping, tagging, publishing the GitHub release) is a call for whoever's actually operating
the deployment, the same way merging a PR or deploying to the VM is. Don't tag a release as a side
effect of finishing an unrelated task without asking; do flag when a batch of merged work looks
like it adds up to one.
