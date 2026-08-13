/**
 * The only module permitted to read `process.env` (AGENTS.md, Code Style).
 *
 * Everything is parsed once at boot and handed downward as a typed value, so a
 * missing or malformed variable fails immediately with a readable message rather
 * than surfacing as `undefined` somewhere in a rule three hours later.
 *
 * Secrets are grouped by *failure domain*, not by convenience: `publish` and
 * `listen` are separate objects because the write path and the read path must
 * never share credentials (AGENTS.md rule 3). Keeping them apart in the type
 * makes an accidental cross-wiring a compile error rather than a policy note.
 */
import { z } from "zod";

const bool = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .describe('literal "true" or "false"');

/** Same message whether the variable is absent or empty — both are the same mistake. */
const required = (what: string) =>
  z.string({ error: `${what} is required` }).min(1, `${what} is required`);

/**
 * "Not set" and "set to nothing" must mean the same thing for anything with a
 * meaningful default.
 *
 * `prune()` at the bottom of this file strips `undefined` so zod's
 * `.default()` applies — but `KEY=` in a `.env` file does not load as
 * `undefined`, it loads as `""`, which sails straight past that and reaches
 * the schema. For a `z.string().default("Sheet1")` that yields `""` instead
 * of `"Sheet1"`; for a `z.coerce.number()` it yields `0`, because
 * `Number("") === 0`.
 *
 * That was not hypothetical. `ANYA_RELEVANCE_THRESHOLD=` produced a threshold
 * of `0`, and the gate that consumes it asks `score >= threshold` — always
 * true — so blanking the line, the ordinary way to unset a variable, turned
 * the relevance filter into "reply to everything". Blanking the model ids
 * sent `""` as a model name; blanking `WHATSAPP_SESSION_DIR` wrote the
 * WhatsApp credentials to an empty path, silently forcing a re-pair; blanking
 * a `DIRECTORY_COLUMN_*` name blanked that column for every row, and a blank
 * Role column is read downstream as "intentionally unmatched", which revokes
 * every directory-synced grant without flagging a single row for review.
 *
 * The two fields that already got this right (`ORGANIZATION_SLUG`,
 * `WHATSAPP_PHONE_NUMBER`) used exactly this wrapper inline; it is named here
 * so every field can use it and the intent is visible at each call site.
 */
const blankAsUnset = <T extends z.ZodTypeAny>(inner: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), inner);

/** A string setting whose default is meaningful — blank means "use the default". */
const defaulted = (fallback: string) =>
  blankAsUnset(z.string().min(1).default(fallback));

/** A positive integer setting — blank means "use the default", and `0` is rejected
 * rather than silently accepted as a disabled safety check. */
const positiveInt = (fallback: number) =>
  blankAsUnset(z.coerce.number().int().positive().default(fallback));

const schema = z.object({
  nodeEnv: z.enum(["development", "test", "production"]).default("development"),
  logLevel: z
    .enum(["trace", "debug", "info", "warn", "error", "fatal"])
    .default("info"),

  /**
   * All human-facing date arithmetic happens in this zone, never UTC. "T-1 day"
   * means one day before the event *in the chapter's timezone*.
   * See agents/architecture/reconciliation.md case 14.
   */
  chapterTimezone: defaulted("Asia/Kolkata"),

  databaseUrl: required("DATABASE_URL"),

  /**
   * Optional (ADR 0008): the self-deploy-per-org model means a deployment's
   * database normally holds exactly one organization, seeded by
   * `pnpm seed:org`, and it's found without naming it. Set this only to
   * disambiguate if more than one organization row ever exists in one
   * database — `identity/organization.ts` throws a ConfigError rather than
   * guessing if it's needed and absent.
   */
  organizationSlug: blankAsUnset(z.string().optional()),

  safety: z.object({
    /** Evaluate rules and log intent; send nothing. */
    dryRun: bool.default(true),
    /** Force every proactive message to the organiser DM regardless of rule audience. */
    shadowMode: bool.default(true),
    /** Hard cap, not advisory. Replies to humans are never budget-limited. */
    maxProactivePerDay: positiveInt(3),
  }),

  /**
   * ADR 0013's extensible trigger-rule pipeline (`agent/triggers.ts`): what,
   * besides an explicit @mention or command, makes Anya respond in a group.
   * The classifier-backed rule is off by default — this changes standing
   * behaviour (every un-mentioned group message now costs a classifier
   * call) and existing deployments should opt in deliberately, not inherit
   * it silently on upgrade.
   */
  relevance: z.object({
    /** The cheap-model relevance-classifier rule. */
    enabled: bool.default(false),
    /** 1-100. Lower means more messages soft-trigger a turn. Floor is 1, not
     * 0: `score >= 0` is always true, so 0 does not mean "very permissive",
     * it means "the gate is off" — and it was reachable by accident. Turning
     * the rule off is what `enabled` is for. */
    threshold: blankAsUnset(
      z.coerce.number().int().min(1).max(100).default(70),
    ),
    /** Minutes a chat stays on cooldown after *any* soft rule fires, before
     * another one can — the anti-spam backstop for a fast-moving chat where
     * several messages in a row might each qualify on their own. Shared by
     * the name-keyword rule and the classifier rule alike (`agent/cooldown.ts`). */
    cooldownMinutes: blankAsUnset(z.coerce.number().positive().default(5)),
    /** Above this many messages in `volumeWindowMinutes` for one chat, the
     * classifier rule is skipped entirely, not just cooled down — the cost
     * control the user asked for directly: a genuinely busy conversation
     * should not run a paid classifier call on every single message just
     * because each one might individually clear the relevance threshold. */
    volumeThreshold: positiveInt(30),
    volumeWindowMinutes: blankAsUnset(z.coerce.number().positive().default(60)),
    /** The free, deterministic name-keyword rule (does the text say "anya"
     * at all, no @mention entity required) — no classifier call, so it's
     * not subject to the volume cap above. On by default: negligible cost,
     * closely matches "explicitly tag her" in spirit. */
    nameKeywordEnabled: bool.default(true),
  }),

  whatsapp: z
    .object({
      sessionDir: defaulted(".wa-session"),
      /**
       * Deliberately not `.min(1)` — an unset group JID puts transport/ into a
       * friendly discovery mode (every group message logs its chatId) rather than
       * failing boot, since you don't know the value until you're already
       * receiving messages from the group. See src/index.ts.
       */
      groupJid: z.string().default(""),
      organiserDmJid: z.string().default(""),
      authMethod: z.enum(["pairing", "qr"]).default("pairing"),
      /**
       * zaileys computes `MessageContext.isPrefix` from this itself — the
       * trigger gate (src/identity/trigger.ts) just reads the resulting
       * `InboundMessage.isCommand` flag, never string-matches a prefix itself.
       */
      /** Not `defaulted()`: an explicitly blank prefix is unambiguously a
       * mistake — it would make every message a command — and this file's
       * existing decision (with a test naming it) is to fail loudly rather
       * than quietly substitute "/". Blank-means-default is right for a
       * setting where blank has no dangerous reading; this isn't one. */
      commandPrefix: z.string().min(1).default("/"),
      /**
       * E.164 digits, no leading '+' — zaileys' documented pairing-code format.
       * `z.preprocess` maps an empty string (what `.env`'s `KEY=` loads as, not
       * `undefined`) to `undefined` so "not provided" and "blank" mean the same
       * thing here, same as every other optional secret in this file.
       */
      phoneNumber: blankAsUnset(
        z
          .string()
          .regex(
            /^\d{8,15}$/,
            "WHATSAPP_PHONE_NUMBER must be 8-15 digits, no '+' prefix",
          )
          .optional(),
      ),
    })
    .refine((w) => w.authMethod !== "pairing" || !!w.phoneNumber, {
      message:
        "WHATSAPP_PHONE_NUMBER is required when WHATSAPP_AUTH_METHOD=pairing",
      path: ["phoneNumber"],
    }),

  notion: z.object({
    token: z.string().default(""),
    tasksDbId: z.string().default(""),
    eventOpsDbId: z.string().default(""),
  }),

  /**
   * Pipedream Connect (plan 0003) — the single MCP broker replacing per-app
   * servers. Same absent-means-disabled posture as `notion` above: an empty
   * `clientId` means the feature simply does not activate rather than this
   * failing boot, which matters because a chapter may run for a while with
   * zero third-party integrations connected.
   */
  pipedream: z.object({
    clientId: z.string().default(""),
    clientSecret: z.string().default(""),
    projectId: z.string().default(""),
    environment: z.enum(["development", "production"]).default("development"),
  }),

  /**
   * Attachment storage (Cloudflare R2, S3-compatible). Optional, same
   * absent-means-disabled posture as `notion` above — `attachments/r2.ts`
   * treats an empty `accountId`/`accessKeyId`/etc. as "not configured" and
   * the feature simply doesn't activate, rather than this failing boot.
   */
  attachments: z.object({
    r2AccountId: z.string().default(""),
    r2AccessKeyId: z.string().default(""),
    r2SecretAccessKey: z.string().default(""),
    r2BucketName: z.string().default(""),
    /** The S3-compatible endpoint, e.g.
     * `https://<account-id>.r2.cloudflarestorage.com` — never the public
     * `pub-*.r2.dev` URL, which is unauthenticated. */
    r2Endpoint: z.string().default(""),
    /** `scripts/evict-attachments.ts` (chat archive plan Phase 4). A
     * deliberate policy choice, not a capacity limit — R2 storage is cheap
     * enough at chapter scale that nothing forces this; see that plan's
     * own R2-pricing correction. */
    retentionDays: positiveInt(365),
  }),

  /** Write path. Official APIs, real chapter accounts. Never shared with `listen`. */
  publish: z.object({
    uploadPostApiKey: z.string().default(""),
    uploadPostProfile: z.string().default(""),
    x: z.object({
      apiKey: z.string().default(""),
      apiSecret: z.string().default(""),
      accessToken: z.string().default(""),
      accessTokenSecret: z.string().default(""),
    }),
  }),

  /** Read path. Third-party, read-only. Must never hold an account credential. */
  listen: z.object({
    twitterApiIoKey: z.string().default(""),
    hikerApiKey: z.string().default(""),
    scrapeCreatorsKey: z.string().default(""),
  }),

  model: z.object({
    anthropicApiKey: z.string().default(""),
    main: defaulted("claude-sonnet-5"),
    cheap: defaulted("claude-haiku-4-5-20251001"),
    /** ADR 0014 — embeddings only, never inference. Empty is a supported
     * state: recall degrades to full-text plus trigram, which is exactly the
     * pre-embedding behaviour, so this is a relevance setting rather than a
     * required credential. */
    openaiApiKey: z.string().default(""),
  }),

  /**
   * ADR 0009. Only read by `scripts/sync-directory.ts`, never by the main
   * process — but kept in this shared schema rather than a parallel one, so
   * there is still exactly one validated config shape and one reader of
   * `process.env` in the whole codebase.
   */
  directorySync: z.object({
    spreadsheetId: z.string().default(""),
    sheetName: defaulted("Sheet1"),
    /** Path to the downloaded service-account JSON key file — never the key
     * content itself in an env var. See agents/workflows/google-sheets-setup.md. */
    serviceAccountKeyPath: z.string().default(""),
    /** Used by libphonenumber-js when a row's phone number has no country code. */
    defaultCountry: blankAsUnset(z.string().length(2).default("IN")),
    /** Blank is not a valid column name — a blank Role column in particular
     * reads downstream as "every person is intentionally unmatched", which
     * revokes every directory-synced grant without flagging one row. */
    columns: z.object({
      phone: defaulted("Phone"),
      name: defaulted("Name"),
      domain: defaulted("Domain"),
      role: defaulted("Role"),
      bio: defaulted("Details"),
    }),
    socialColumns: z.object({
      instagram: defaulted("Instagram"),
      linkedin: defaulted("LinkedIn"),
      twitter: defaulted("Twitter"),
      github: defaulted("GitHub"),
      portfolio: defaulted("Portfolio"),
    }),
  }),
});

export type Config = z.infer<typeof schema>;

function read(env: NodeJS.ProcessEnv) {
  return {
    nodeEnv: env.NODE_ENV,
    logLevel: env.LOG_LEVEL,
    chapterTimezone: env.CHAPTER_TIMEZONE,
    databaseUrl: env.DATABASE_URL,
    organizationSlug: env.ORGANIZATION_SLUG,
    safety: {
      dryRun: env.ANYA_DRY_RUN,
      shadowMode: env.ANYA_SHADOW_MODE,
      maxProactivePerDay: env.ANYA_MAX_PROACTIVE_PER_DAY,
    },
    relevance: {
      enabled: env.ANYA_RELEVANCE_ENABLED,
      threshold: env.ANYA_RELEVANCE_THRESHOLD,
      cooldownMinutes: env.ANYA_RELEVANCE_COOLDOWN_MINUTES,
      volumeThreshold: env.ANYA_RELEVANCE_VOLUME_THRESHOLD,
      volumeWindowMinutes: env.ANYA_RELEVANCE_VOLUME_WINDOW_MINUTES,
      nameKeywordEnabled: env.ANYA_NAME_KEYWORD_TRIGGER_ENABLED,
    },
    whatsapp: {
      sessionDir: env.WHATSAPP_SESSION_DIR,
      groupJid: env.WHATSAPP_GROUP_JID,
      organiserDmJid: env.ANYA_ORGANISER_DM_JID,
      authMethod: env.WHATSAPP_AUTH_METHOD,
      phoneNumber: env.WHATSAPP_PHONE_NUMBER,
      commandPrefix: env.WHATSAPP_COMMAND_PREFIX,
    },
    notion: {
      token: env.NOTION_TOKEN,
      tasksDbId: env.NOTION_TASKS_DB_ID,
      eventOpsDbId: env.NOTION_EVENT_OPS_DB_ID,
    },
    pipedream: {
      clientId: env.PIPEDREAM_CLIENT_ID,
      clientSecret: env.PIPEDREAM_CLIENT_SECRET,
      projectId: env.PIPEDREAM_PROJECT_ID,
      environment: env.PIPEDREAM_ENVIRONMENT,
    },
    attachments: {
      r2AccountId: env.R2_ACCOUNT_ID,
      r2AccessKeyId: env.R2_ACCESS_KEY_ID,
      r2SecretAccessKey: env.R2_SECRET_ACCESS_KEY,
      r2BucketName: env.R2_BUCKET_NAME,
      r2Endpoint: env.R2_ENDPOINT,
      retentionDays: env.ANYA_ATTACHMENT_RETENTION_DAYS,
    },
    publish: {
      uploadPostApiKey: env.UPLOAD_POST_API_KEY,
      uploadPostProfile: env.UPLOAD_POST_PROFILE,
      x: {
        apiKey: env.X_API_KEY,
        apiSecret: env.X_API_SECRET,
        accessToken: env.X_ACCESS_TOKEN,
        accessTokenSecret: env.X_ACCESS_TOKEN_SECRET,
      },
    },
    listen: {
      twitterApiIoKey: env.TWITTERAPI_IO_KEY,
      hikerApiKey: env.HIKERAPI_KEY,
      scrapeCreatorsKey: env.SCRAPECREATORS_KEY,
    },
    model: {
      anthropicApiKey: env.ANTHROPIC_API_KEY,
      main: env.ANYA_MODEL_MAIN,
      cheap: env.ANYA_MODEL_CHEAP,
      openaiApiKey: env.OPENAI_API_KEY,
    },
    directorySync: {
      spreadsheetId: env.DIRECTORY_SHEET_ID,
      sheetName: env.DIRECTORY_SHEET_NAME,
      serviceAccountKeyPath: env.DIRECTORY_SERVICE_ACCOUNT_KEY_PATH,
      defaultCountry: env.DIRECTORY_DEFAULT_COUNTRY,
      columns: {
        phone: env.DIRECTORY_COLUMN_PHONE,
        name: env.DIRECTORY_COLUMN_NAME,
        domain: env.DIRECTORY_COLUMN_DOMAIN,
        role: env.DIRECTORY_COLUMN_ROLE,
        bio: env.DIRECTORY_COLUMN_BIO,
      },
      socialColumns: {
        instagram: env.DIRECTORY_COLUMN_INSTAGRAM,
        linkedin: env.DIRECTORY_COLUMN_LINKEDIN,
        twitter: env.DIRECTORY_COLUMN_TWITTER,
        github: env.DIRECTORY_COLUMN_GITHUB,
        portfolio: env.DIRECTORY_COLUMN_PORTFOLIO,
      },
    },
  };
}

/** Strip keys whose value is `undefined` so zod `.default()` applies. */
function prune(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = prune(v);
  }
  return out;
}

/**
 * Parse configuration. Takes the environment as a parameter rather than reading
 * the global so tests can supply one (conventions/typescript.md: dependencies
 * are parameters).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(prune(read(env)));
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
