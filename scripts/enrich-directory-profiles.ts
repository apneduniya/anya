#!/usr/bin/env node
/**
 * Fills `directory_profiles.socials`/`.bio` from real chat data already in
 * this database — the two profile fields that (per the earlier audit) have
 * no writer anywhere in the live system, `directory_profiles.bio`/`.socials`
 * were never populated even by chat-driven onboarding (`add_or_update_
 * member`), only ever by the now-deleted "anya-mock" fixture's hand-written
 * text.
 *
 * Two different mechanisms, chosen per field for how much hallucination risk
 * each one carries:
 *
 * - `socials`: deterministic regex over a person's OWN sent messages, never
 *   an LLM guess. Only a real URL they themselves typed counts — no
 *   "@handle mentioned nearby" heuristic, which would be far more likely to
 *   misattribute someone else's handle to them.
 * - `bio`: a cheap-model classifier, but constrained to compose from ONLY
 *   that person's own self-reported `memories` rows (never third-party
 *   claims about them, and never raw chat text) — the same
 *   already-provenance-checked, already-confidence-scored facts this
 *   codebase's memory extraction produced. Skipped entirely (never a forced
 *   guess) when fewer than MIN_SELF_FACTS_FOR_BIO exist.
 *
 * Never overwrites an existing non-empty `bio`/`socials` entry — a human
 * (or a future chat-driven correction) always wins over this script.
 *
 * Usage: `pnpm enrich:directory-profiles [--dry-run] [--limit 5]`
 */
import { parseArgs } from "node:util";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import { directoryProfiles, memories, messages } from "../src/db/schema.js";
import { getOrganization } from "../src/identity/organization.js";
import { createLogger } from "../src/lib/index.js";
import { callOpenAiClassifier } from "../src/lib/openai-classifier.js";
import type { Jid } from "../src/transport/jid.js";

const { values: args } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    limit: { type: "string" },
  },
});

const config = loadConfig();
const log = createLogger({ level: config.logLevel, pretty: config.logPretty });

/** Below this many usable self-report facts, a bio would be stretching one
 * or two lines into something that reads as more authoritative than it is —
 * skip rather than force a thin summary. */
const MIN_SELF_FACTS_FOR_BIO = 2;
const MAX_SELF_FACTS_FOR_BIO = 20;

interface SocialPattern {
  readonly platform: string;
  readonly regex: RegExp;
  /** Path segments that are part of a post/feature URL, not a profile
   * handle — matching one of these means "skip, this isn't a profile link". */
  readonly reserved: ReadonlySet<string>;
}

const SOCIAL_PATTERNS: readonly SocialPattern[] = [
  {
    platform: "instagram",
    regex: /(?:https?:\/\/)?(?:www\.)?instagram\.com\/([a-zA-Z0-9_.]+)/gi,
    reserved: new Set([
      "p",
      "reel",
      "reels",
      "stories",
      "explore",
      "accounts",
      "direct",
      "tv",
    ]),
  },
  {
    platform: "twitter",
    regex: /(?:https?:\/\/)?(?:www\.)?(?:twitter|x)\.com\/([a-zA-Z0-9_]+)/gi,
    reserved: new Set([
      "status",
      "home",
      "explore",
      "notifications",
      "messages",
      "i",
      "search",
      "intent",
    ]),
  },
  {
    platform: "linkedin",
    regex: /(?:https?:\/\/)?(?:www\.)?linkedin\.com\/in\/([a-zA-Z0-9_-]+)/gi,
    reserved: new Set(),
  },
  {
    platform: "github",
    regex: /(?:https?:\/\/)?(?:www\.)?github\.com\/([a-zA-Z0-9_-]+)/gi,
    reserved: new Set([
      "orgs",
      "features",
      "marketplace",
      "topics",
      "collections",
      "sponsors",
      "settings",
    ]),
  },
];

function extractSocials(
  messageBodies: readonly string[],
): Record<string, string> {
  const found: Record<string, string> = {};
  for (const body of messageBodies) {
    for (const { platform, regex, reserved } of SOCIAL_PATTERNS) {
      for (const match of body.matchAll(regex)) {
        const handle = match[1];
        if (!handle || reserved.has(handle.toLowerCase())) continue;
        found[platform] ??= handle;
      }
    }
  }
  return found;
}

const bioSchema = z.object({
  bio: z.string().min(1).max(200).nullable(),
});

const BIO_SYSTEM_PROMPT = `You write ONE short bio sentence (max ~160 characters) about a person, using ONLY the \
facts listed below — each one was already verified as something this exact person said about themselves. Never \
add, infer, or guess anything not explicitly present in the list. Do not invent a role, skill, or affiliation that \
isn't stated. If the facts are too thin, contradictory, or simply don't add up to a coherent one-sentence bio, \
return null rather than fabricating one.`;

async function synthesiseBio(
  selfFacts: readonly string[],
): Promise<string | null> {
  if (selfFacts.length < MIN_SELF_FACTS_FOR_BIO) return null;
  if (config.model.openaiApiKey.length === 0) return null;

  const outcome = await callOpenAiClassifier(
    { apiKey: config.model.openaiApiKey, model: config.model.cheap },
    {
      systemPrompt: BIO_SYSTEM_PROMPT,
      userContent: { facts: selfFacts.slice(0, MAX_SELF_FACTS_FOR_BIO) },
      schema: bioSchema,
      schemaName: "bio_synthesis",
      maxOutputTokens: 256,
    },
    { event: "enrichDirectoryProfiles" },
  );
  if (outcome.kind !== "ok") return null;
  return outcome.parsed.bio;
}

async function main(): Promise<void> {
  const limit = args.limit ? Number(args.limit) : undefined;

  const handle = connect(config.databaseUrl);
  try {
    const organization = await getOrganization(
      handle.db,
      config.organizationSlug,
    );
    if (!organization) {
      log.error("no organization seeded — nothing to enrich");
      process.exitCode = 1;
      return;
    }

    const profiles = await handle.db
      .select({
        contactJid: directoryProfiles.contactJid,
        bio: directoryProfiles.bio,
        socials: directoryProfiles.socials,
      })
      .from(directoryProfiles)
      .where(eq(directoryProfiles.organizationId, organization.id));

    const bounded = limit !== undefined ? profiles.slice(0, limit) : profiles;
    log.info(
      { candidateCount: bounded.length },
      "enrich: profiles to consider",
    );

    let socialsUpdated = 0;
    let biosUpdated = 0;
    let skippedHadBio = 0;
    let skippedThinFacts = 0;

    for (const profile of bounded) {
      const jid = profile.contactJid as Jid;

      // ── socials: deterministic, from this person's own sent messages ──
      const existingSocials = (profile.socials ?? {}) as Record<string, string>;
      const ownMessages = await handle.db
        .select({ body: messages.body })
        .from(messages)
        .where(eq(messages.senderJid, jid));
      const newSocials = extractSocials(ownMessages.map((m) => m.body));
      const mergedSocials = { ...newSocials, ...existingSocials }; // existing always wins
      const socialsChanged =
        JSON.stringify(mergedSocials) !== JSON.stringify(existingSocials);

      // ── bio: classifier, from this person's own self-report memories only ──
      let newBio: string | null = null;
      if (!profile.bio) {
        const selfFacts = await handle.db
          .select({ content: memories.content })
          .from(memories)
          .where(
            and(
              eq(memories.subjectJid, jid),
              eq(memories.authoredByJid, jid),
              isNull(memories.validTo),
              isNull(memories.forgottenReason),
            ),
          );
        if (selfFacts.length < MIN_SELF_FACTS_FOR_BIO) {
          skippedThinFacts++;
        } else {
          newBio = await synthesiseBio(selfFacts.map((f) => f.content));
        }
      } else {
        skippedHadBio++;
      }

      if (args["dry-run"]) {
        if (socialsChanged) socialsUpdated++;
        if (newBio) biosUpdated++;
        continue;
      }

      if (socialsChanged || newBio) {
        await handle.db
          .update(directoryProfiles)
          .set({
            ...(socialsChanged ? { socials: mergedSocials } : {}),
            ...(newBio ? { bio: newBio } : {}),
          })
          .where(
            and(
              eq(directoryProfiles.organizationId, organization.id),
              eq(directoryProfiles.contactJid, jid),
            ),
          );
        if (socialsChanged) socialsUpdated++;
        if (newBio) biosUpdated++;
      }
    }

    // Never logs a contactJid/name — see roles-repository.ts's own
    // `upsertMemberProfile` fix earlier in this project for why.
    log.info(
      {
        dryRun: args["dry-run"],
        socialsUpdated,
        biosUpdated,
        skippedAlreadyHadBio: skippedHadBio,
        skippedThinSelfFacts: skippedThinFacts,
      },
      "enrich: done",
    );
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
});
