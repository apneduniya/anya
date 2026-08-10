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
  chapterTimezone: z.string().default("Asia/Kolkata"),

  databaseUrl: required("DATABASE_URL"),

  /**
   * Optional (ADR 0008): the self-deploy-per-org model means a deployment's
   * database normally holds exactly one organization, seeded by
   * `pnpm seed:org`, and it's found without naming it. Set this only to
   * disambiguate if more than one organization row ever exists in one
   * database — `identity/organization.ts` throws a ConfigError rather than
   * guessing if it's needed and absent.
   */
  organizationSlug: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().optional(),
  ),

  safety: z.object({
    /** Evaluate rules and log intent; send nothing. */
    dryRun: bool.default(true),
    /** Force every proactive message to the organiser DM regardless of rule audience. */
    shadowMode: bool.default(true),
    /** Hard cap, not advisory. Replies to humans are never budget-limited. */
    maxProactivePerDay: z.coerce.number().int().positive().default(3),
  }),

  whatsapp: z
    .object({
      sessionDir: z.string().default(".wa-session"),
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
      commandPrefix: z.string().min(1).default("/"),
      /**
       * E.164 digits, no leading '+' — zaileys' documented pairing-code format.
       * `z.preprocess` maps an empty string (what `.env`'s `KEY=` loads as, not
       * `undefined`) to `undefined` so "not provided" and "blank" mean the same
       * thing here, same as every other optional secret in this file.
       */
      phoneNumber: z.preprocess(
        (v) => (v === "" ? undefined : v),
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
    main: z.string().default("claude-sonnet-5"),
    cheap: z.string().default("claude-haiku-4-5-20251001"),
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
