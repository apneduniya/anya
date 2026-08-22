/**
 * The only module permitted to read `process.env` (AGENTS.md, Code Style).
 *
 * Everything is parsed once at boot and handed downward as a typed value, so a
 * missing or malformed variable fails immediately with a readable message rather
 * than surfacing as `undefined` somewhere in a rule three hours later.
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
const defaulted = (fallback: string) => blankAsUnset(z.string().min(1).default(fallback));

/** A positive integer setting — blank means "use the default", and `0` is rejected
 * rather than silently accepted as a disabled safety check. */
const positiveInt = (fallback: number) =>
  blankAsUnset(z.coerce.number().int().positive().default(fallback));

/** Node's own `setTimeout`/`setInterval` ceiling (`2^31 - 1`, a signed 32-bit
 * int internally) — a delay above this silently fires almost immediately
 * instead of waiting (verified against Node's own documented behavior, not
 * assumed). Any millisecond-duration config field a real timer is built from
 * (`agent/message-batch.ts`'s `debounceMs`/`maxWaitMs`) must stay under it,
 * or "configure a longer wait" silently becomes "configure the opposite". */
const MAX_SETTIMEOUT_MS = 2_147_483_647;

const schema = z.object({
  nodeEnv: z.enum(["development", "test", "production"]).default("development"),
  logLevel: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  /**
   * Human-readable, colorized log output (`pino-pretty`) instead of raw
   * JSON lines. Deliberately its own setting, not derived from `nodeEnv`
   * (found in review 2026-08-15 to be the previous, broken behaviour) —
   * `nodeEnv` also gates a real safety check
   * (`tools/pipedream/index.ts`'s `resolveEnvironment`, refusing to build a
   * server config when `PIPEDREAM_ENVIRONMENT` doesn't match `NODE_ENV`), so
   * flipping it just to get readable logs would risk breaking that
   * unrelated check. "I want readable terminal output" and "this is a
   * production deployment" are orthogonal — a real `NODE_ENV=production`
   * run on your own machine is exactly the case that needs both at once.
   */
  logPretty: bool.default(false),

  /**
   * Short commit sha of the build being run, supplied by whatever deployed
   * it. Optional on purpose: a bare-metal or VM checkout can be identified
   * from its own `.git` at boot instead (`lib/build-info.ts`), so requiring
   * this would break the two most common ways Anya actually runs. Set it in
   * the Docker image, where no `.git` ships.
   */
  buildSha: z.string().optional(),

  /**
   * Shell command run by `scripts/health-check.ts` when a check fails, or when
   * the script itself cannot run. Absent means no alerting, the same
   * absent-means-disabled posture every other optional credential here takes.
   *
   * A command rather than a vendor, deliberately. `health-check.ts`'s own doc
   * comment refuses to pick an alerting vendor — "adding one without being
   * asked would be exactly the dependency-without-a-recorded-reason AGENTS.md
   * warns against" — and that reasoning survives: a `curl` to whatever the
   * deployment already uses is the operator's choice, made in `.env`, with no
   * new dependency in this repo.
   *
   * The failure text is passed to the command in `ANYA_ALERT_MESSAGE`, never
   * interpolated into the command string. That is not a style preference: the
   * message contains a lock holder's client address and other values read out
   * of the database, and splicing those into a shell string is command
   * injection with extra steps.
   */
  alertCommand: blankAsUnset(z.string().optional()),

  /**
   * Dead-man's-switch ping URL, called by `scripts/health-check.ts` on every
   * run — the plain URL on success, `<url>/fail` on failure. Absent means no
   * pinging.
   *
   * This is the one thing `alertCommand` structurally cannot do: an alert
   * command runs *on the VM*, so it is silent precisely when the VM is gone.
   * A dead-man's switch inverts that — the monitor alerts when the pings
   * *stop*, so a dead box, a severed network, or a provider incident all
   * surface. See `docs/research/platform-research.md` §31 for the vendor
   * choice and its verified limits.
   *
   * Capability-bearing, so treat it as a credential: anyone holding this URL
   * can signal the check healthy. It is never logged.
   */
  healthPingUrl: blankAsUnset(z.string().url().optional()),

  /**
   * All human-facing date arithmetic happens in this zone, never UTC. "T-1 day"
   * means one day before the event *in the chapter's timezone*.
   * See agents/architecture/reconciliation.md case 14.
   */
  chapterTimezone: defaulted("Asia/Kolkata"),

  databaseUrl: required("DATABASE_URL"),

  /**
   * A real, standing incident (2026-08-20/21) is why this exists: `pnpm
   * mock:whatsapp`'s own `real-cast.ts` reads real `directory_profiles`/
   * `chapter_groups` for realistic test names, but the *writes* a test turn
   * makes — `recordInboundMessage`/`recordOutboundMessage`, memory
   * extraction, `create_automation` — used to land in that exact same
   * database. Eleven fabricated test messages ended up in the real 51-member
   * chapter group's real `messages` rows, one of them later recalled by the
   * *real* production Anya and repeated to a *real* chapter member as if it
   * had actually happened — see `scripts/sync-mock-db.ts`'s header for the
   * full incident writeup and the fix. Optional and unset by default:
   * `scripts/mock-whatsapp.ts` refuses to start without it rather than ever
   * silently falling back to `databaseUrl` (`describeMockDbSafetyError` in
   * that same file is the one place this gets checked).
   */
  mockDatabaseUrl: blankAsUnset(z.string().optional()),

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
    threshold: blankAsUnset(z.coerce.number().int().min(1).max(100).default(70)),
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
    /** Seconds a chat stays on cooldown after the *name-keyword* rule fires,
     * separate from `cooldownMinutes` above.
     *
     * These were one shared cooldown until 2026-08-21, and sharing them was
     * wrong in a way that only shows up in a real group: `cooldownMinutes`
     * exists to rate-limit *speculative* interjections — the classifier
     * deciding a message might be about her — and five minutes is a sensible
     * bar for that. Being named is not speculative. Someone typing her name is
     * addressing her, and thirteen suppressions in six hours of production
     * traffic read from the outside as "she answered once and then went quiet".
     *
     * Same reasoning `createSameSenderContinuationRule` already uses to bypass
     * the shared cooldown entirely: the cooldown's purpose is limiting
     * conversations nobody invited her into. Not zero, though — a chat
     * *discussing* her says her name repeatedly, and each fire is a real
     * priced turn, so this bounds a runaway without imposing silence. */
    nameKeywordCooldownSeconds: blankAsUnset(z.coerce.number().nonnegative().default(60)),
    /** 0-100, the bar a *named* message must clear to be treated as addressed
     * to her rather than about her. Deliberately lower than `threshold` above:
     * being named is already real evidence, so the classifier's job here is to
     * catch third-person chatter, not to be talked into speaking. */
    nameKeywordThreshold: blankAsUnset(z.coerce.number().int().min(1).max(100).default(40)),
  }),

  /**
   * Conversation continuity, extending ADR 0013 — two further, materially
   * different reasons a group message with no @mention/command/name-keyword
   * still deserves a reply: it's the same sender continuing right after
   * Anya's own last reply (free, DB-backed), or it's a WhatsApp reply-quote
   * to one of her messages (classifier-judged, since a reply-quote is a
   * strong signal, not proof — someone can tap "reply" on whatever bubble is
   * on screen while addressing a different human entirely).
   *
   * A separate master switch from `relevance.enabled` on purpose: this is a
   * materially different feature (never treats an *unrelated* message as
   * addressed to her, unlike the relevance classifier), not a tuning knob on
   * the existing one, and an existing deployment should opt in deliberately
   * rather than inherit new standing behaviour silently on upgrade.
   */
  continuation: z.object({
    enabled: bool.default(false),
    /** The free same-sender-continuation rule — deliberately bypasses
     * `relevance.cooldownMinutes` entirely (`agent/triggers.ts`'s
     * `createSameSenderContinuationRule` doc comment has the full
     * reasoning): it only ever fires for the one sender Anya just replied
     * to, never a fresh interjection, so it's self-limiting without needing
     * the shared anti-spam cooldown. */
    sameSenderEnabled: bool.default(true),
    /** How long after Anya's own last reply a same-sender follow-up still
     * counts as continuing that exchange, rather than a fresh, unrelated
     * message that happens to come from the same person later. */
    sameSenderWindowMinutes: blankAsUnset(z.coerce.number().positive().default(5)),
    /** The classifier-judged reply-to-Anya rule. */
    replyToAnyaEnabled: bool.default(true),
    /** 1-100, same floor-of-1 trap `relevance.threshold` already guards
     * against: `score >= 0` is always true, so 0 must never silently mean
     * "always on" — `replyToAnyaEnabled: false` is what turns the rule off. */
    replyToAnyaThreshold: blankAsUnset(z.coerce.number().int().min(1).max(100).default(65)),
  }),

  /**
   * `memory/extract.ts`'s classifier normally only ever runs on the one
   * message that actually triggered a turn (`agent/turn.ts`'s call site) —
   * which means anything said in a message that never triggers Anya at all
   * (no mention, no name-keyword, relevance/continuation off or missed) is
   * never even considered for extraction, gone the moment it scrolls out of
   * `history.ts`'s window. Confirmed as a real gap 2026-08-22: a real
   * meeting time and a real ticket-launch time were only captured because
   * the messages stating them happened to also trigger a turn; nothing
   * guarantees that in general.
   *
   * Off by default, same reasoning as `relevance`/`continuation` above and
   * for the identical cost concern: this runs the extraction classifier on
   * *every* incoming message in every chat, not just triggered ones — a real,
   * standing per-message cost a busy chapter group should opt into
   * deliberately, not inherit silently on upgrade.
   */
  alwaysExtract: z.object({
    enabled: bool.default(false),
  }),

  /**
   * Human-like multi-bubble texting (`agent/bubble-marker.ts`,
   * `agent/handle-message.ts`): splitting a reply into several short WhatsApp
   * messages, paced with a typing indicator between them, the way a person
   * actually texts rather than sending one long paragraph.
   */
  multiBubble: z.object({
    /** Stylistic — how she formats a reply she'd already decided to send,
     * not a new reason to speak — so this defaults ON, unlike this
     * codebase's cost/social-control axis (`relevance.enabled`,
     * `continuation.enabled`), which defaults OFF for exactly the opposite
     * reason (a new *reason to speak* should never turn on silently).
     *
     * **That justification was written for the opt-in `[[break]]` marker and
     * is now only half the story** (flagged in review 2026-08-20; the
     * operator was asked directly and **confirmed the same day: keep this
     * enabled**, accepting the trade below knowingly rather than by
     * inherited default — human-feeling texting is the point of the
     * feature). Since `bubble-marker.ts` inverted to an
     * opt-out newline split on 2026-08-19, this same flag no longer means
     * "occasionally split a reply the model explicitly marked" — it means
     * *every* multi-line reply is split, so a turn sends up to
     * `MAX_BUBBLES_PER_TURN` (4) separate WhatsApp messages where it used
     * to send one. Formatting is still all it changes, but 4× the outbound
     * message volume on an unofficial-protocol connection is an
     * account-standing question as well as a cosmetic one, which is more
     * than "purely stylistic" can carry by itself. Set
     * `ANYA_MULTI_BUBBLE_ENABLED=false` to go back to one message per turn. */
    enabled: bool.default(true),
    /** Multiplies the length-proportional pacing delay between successive
     * WhatsApp sends within one turn — `0` disables the artificial pacing
     * entirely (still splits into multiple messages, just back-to-back),
     * `1` is the tuned default feel, `>1` slower/more deliberate. Not
     * `positiveInt`: a fractional multiplier (e.g. `0.5`) is a legitimate,
     * expected value, not a mistake — so `0` is allowed here on purpose,
     * unlike every `positiveInt` field elsewhere in this file. */
    delayMultiplier: blankAsUnset(z.coerce.number().min(0).default(1)),
  }),

  /**
   * `agent/message-batch.ts` — debounces rapid same-sender bubbles into one
   * merged turn before `runTurn` ever sees them, instead of replying to each
   * bubble independently.
   */
  messageBatching: z
    .object({
      /** How long to wait, after each new bubble from the same sender in the
       * same chat, before treating the batch as complete — reset on every new
       * bubble. Launched at 5000ms (matching OpenClaw's own real, shipped
       * WhatsApp default) but lowered the same day a real user reported "Anya
       * is too slow": every single message, burst or not, paid this full delay
       * before a turn even started, and live observation across four separate
       * mock-whatsapp sessions never showed a genuine self-correction burst
       * with an inter-bubble gap over ~1.3 seconds — 5000ms was defending
       * against a shape that never actually occurred while taxing the far more
       * common single-message case. 2000ms leaves comfortable headroom above
       * every observed real gap while cutting that tax by more than half. */
      debounceMs: positiveInt(2000),
      /** Hard ceiling on top of the debounce window above, so a continuous
       * run of messages (each arriving before the previous one's debounce
       * window closes) still gets a reply within a bounded time rather than
       * the timer resetting forever — the gap a real, running n8n community
       * implementation of this same pattern admits it doesn't solve. Kept at
       * the original 5:1 ratio to `debounceMs` when that was lowered
       * (25000 -> 10000), not a value picked independently. */
      maxWaitMs: positiveInt(10000),
    })
    // Greptile P2, this PR's own review, verified real against
    // `message-batch.ts`'s actual logic (`delay = Math.min(debounceMs,
    // remainingMaxWait)`): an inverted pair doesn't error, it silently
    // flushes every batch at `maxWaitMs` on the very first message, turning
    // "debounce" into a fixed timeout with no pause-detection at all. Fails
    // loudly at boot instead, matching this file's own header ("a missing or
    // malformed variable fails immediately... rather than surfacing... three
    // hours later").
    .refine((v) => v.maxWaitMs >= v.debounceMs, {
      message:
        "ANYA_MESSAGE_MAX_WAIT_MS must be >= ANYA_MESSAGE_DEBOUNCE_MS — a smaller ceiling silently disables debouncing (every batch flushes immediately at the ceiling instead of waiting for a pause)",
      path: ["maxWaitMs"],
    })
    .refine((v) => v.debounceMs <= MAX_SETTIMEOUT_MS && v.maxWaitMs <= MAX_SETTIMEOUT_MS, {
      message: `ANYA_MESSAGE_DEBOUNCE_MS and ANYA_MESSAGE_MAX_WAIT_MS must both be <= ${MAX_SETTIMEOUT_MS} — Node's own setTimeout range; a larger value silently fires almost immediately instead of waiting`,
      path: ["maxWaitMs"],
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
      /**
       * Real, elevated authority — a strict superset of the organiser DM,
       * not a second copy of it. Plural, since a chapter's founders are
       * rarely one person. Comma-separated (no existing precedent in this
       * file for a multi-value env var; this establishes one). Trimmed and
       * empty-entries-dropped so a trailing comma or stray space doesn't
       * silently produce a blank JID that then fails `toJid()` at boot.
       *
       * Deliberately separate from `organizations.creatorContacts` (the
       * existing, unchanged, presentation-only "you may call them Creator"
       * honorific stored per-org in the database) — that field grants
       * nothing today and still won't after this exists; this is the new,
       * real mechanism. `identity/access.ts`'s `resolveAccess` grants every
       * capability to anyone here, same bypass the organiser DM already
       * gets; `tools/roles/server.ts`'s `checkAuthority` additionally skips
       * *both* its capability check and its rank check entirely for a
       * creator, which the organiser DM's own bypass does NOT get — the
       * organiser DM has no `role_grants` row of its own, so
       * `checkAuthority`'s independent re-derivation (it does not consult
       * `resolveAccess`'s already-resolved capability set) finds neither a
       * `manage_roles` grant nor a resolvable rank there, and can never
       * actually assign a role via chat (a real, disclosed, pre-existing
       * gap, not something this field's own addition changes). That
       * asymmetry is deliberate: it's the concrete "creator can do something
       * the organiser can't" the operator asked for.
       */
      creatorJids: z
        .string()
        .default("")
        .transform((v) =>
          v.split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0),
        ),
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
          .regex(/^\d{8,15}$/, "WHATSAPP_PHONE_NUMBER must be 8-15 digits, no '+' prefix")
          .optional(),
      ),
    })
    .refine((w) => w.authMethod !== "pairing" || !!w.phoneNumber, {
      message: "WHATSAPP_PHONE_NUMBER is required when WHATSAPP_AUTH_METHOD=pairing",
      path: ["phoneNumber"],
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

  /**
   * Per-scope filesystem workspaces (plan 0005 Phase A) — the foundation
   * both the browser and shell/exec primitives build on. One well-known root
   * directory on purpose, not scattered per-scope config: a single top-level
   * path is what makes host backup ("tar/rsync this one directory") a
   * one-line operation instead of a discovery problem after a VM is already
   * gone (ADR 0004's disposability requires this to be provable, not just
   * asserted).
   */
  workspace: z.object({
    rootDir: defaulted(".anya-workspaces"),
    /** Per scope, not global — one scope's runaway usage must not starve
     * every other scope's workspace on the same disk. */
    quotaBytes: positiveInt(500 * 1024 * 1024),
  }),

  /**
   * The browser automation primitive (plan 0005 Phase 5) — an ambient,
   * persistent-per-scope Chromium profile via Playwright, its data living
   * inside that scope's own filesystem workspace. Off by default,
   * deliberately: unlike Pipedream/R2/embeddings, "not configured" here
   * doesn't just mean absent credentials, it means a real browser binary
   * (`npx playwright install chromium`) has to actually be present on the
   * host — a deployment that hasn't run that step must get "the tool
   * doesn't exist this turn," never a confusing launch failure mid-turn.
   */
  browser: z.object({
    enabled: bool.default(false),
    /**
     * How long a scope's real Chromium context stays alive with no tool call
     * against it, before the idle reaper closes and forgets it. **Added
     * 2026-08-22**, closing a real, live-verified bug: `tools/browser/
     * server.ts` used to launch a brand-new Chromium process every single
     * turn and close the previous one at that same turn's end (confirmed
     * directly against production `journalctl` — six distinct
     * `chromium_headless_` process launches, one per turn, in a 15-minute
     * DM). That collided head-on with the write-confirmation gate: any
     * browser action needing a human's "yes" (`evaluate_js`, `click`, etc.)
     * necessarily spans at least two turns, so by the time the "yes"
     * arrived, the tab it was meant to act on no longer existed — the real
     * "the tab keeps closing" report this closes. Must comfortably outlive
     * `agent/confirmation.ts`'s own `CONFIRMATION_WINDOW_MS` (10 minutes) —
     * a context evicted before a still-open confirmation is answered would
     * just move the same bug from "always" to "only when someone takes
     * their time replying." Default is double that window, not equal to it,
     * for slack against real turn-processing latency on top of the human's
     * own reply time.
     */
    idleTimeoutMinutes: positiveInt(20),
    /**
     * Hard cap on distinct scopes' Chromium contexts alive at once. This
     * host is a single-CPU, ~4GB VM (confirmed via `scripts/health-check.ts`
     * output) — a headless Chromium instance is real, non-trivial memory
     * (100-300MB+), and unlike the idle timeout above (which bounds how
     * *long* one lingers) this bounds how *many* can exist together, in
     * case several scopes browse concurrently before any of them go idle.
     * A refusal past this cap is the same "paused, not broken" posture
     * `refuseIfOverQuota` already uses for workspace storage.
     */
    maxConcurrentContexts: positiveInt(5),
  }),

  /**
   * Deterministic pre-approval for a write-classified tool call, decided
   * ahead of time by an operator-authored rule — never a runtime model
   * judgment (plan 0008 §4, "follow OpenClaw on confirmation decisions").
   * Off by default, matching every other cost/social-control feature here
   * (`relevance`, `continuation`, `alwaysExtract`): an operator turns this
   * on once real friction shows up for a specific, narrow class of write,
   * not by inherited default. `agent/write-allowlist.ts`'s own header
   * documents which single rule exists today and why it's the only one —
   * `share`/roles/connections (scope, capability, and memory-sharing
   * changes) are never candidates for this mechanism, by explicit operator
   * decision, 2026-08-22: "that should be handled by human only."
   */
  writeAllowlist: z.object({
    enabled: bool.default(false),
    /**
     * `write_file` (`tools/workspace/server.ts`) auto-allows when its
     * `path` argument starts with one of these prefixes — comma-separated,
     * same parsing convention as `whatsapp.creatorJids`. Deliberately a
     * narrow, explicit allowlist of *disposable* locations (e.g.
     * `scratch/`), never a default that covers every path: the one real
     * production decline this codebase has for `write_file`
     * (`reports/browser-tab-closing-2026-08-21.md`, plan 0008 §2.1) was
     * exactly the shape a blanket rule would have silently skipped past.
     */
    workspacePathPrefixes: z
      .string()
      .default("scratch/")
      .transform((v) =>
        v.split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
          // Every prefix ends in `/`, appended if the operator omitted it —
          // found in adversarial review, 2026-08-22: `ANYA_WRITE_ALLOWLIST_
          // WORKSPACE_PREFIXES=scratch` (a plausible typo; nothing in the
          // variable's own name implies the trailing slash matters) would
          // otherwise also match `scratch-secrets.md` or any other file
          // merely sharing the string, not the directory, once matched via
          // plain `path.startsWith`. `write-allowlist.ts`'s own
          // `normalizePrefix` does this too, defensively, so this holds
          // even for a caller that doesn't go through config — but fixing
          // it here as well means the value logged/compared anywhere else
          // in this codebase is the same, already-correct string.
          .map((s) => (s.endsWith("/") ? s : `${s}/`)),
      ),
  }),

  /**
   * The credential broker (plan 0005 Phase 3) — a self-hosted, `pgcrypto`-
   * encrypted table (`broker_credentials`), decided 2026-08-14 over AWS
   * Secrets Manager or a dedicated secrets-broker product. Absent-means-
   * disabled, same posture as every other secret in this file: an empty
   * key means `broker/repository.ts` refuses to store or retrieve anything
   * (a loud `ConfigError` at the point of use, not a silent no-op), rather
   * than this failing boot on a deployment that has no shell/exec primitive
   * yet to need it.
   */
  broker: z.object({
    encryptionKey: z.string().default(""),
  }),

  /**
   * Real-dollar usage tracking (plan 0005 Phase 3, decided 2026-08-14: real
   * cost — not raw tokens — one org-wide pool, not per-person/per-domain,
   * warn-then-block behavior at the cap). Absent-means-disabled, same
   * posture as every other optional feature here: a blank `monthlyCapUsd`
   * means uncapped, not zero-budget — this is a real opt-in gate an
   * operator turns on deliberately, not a default that silently starts
   * blocking turns the moment this codebase upgrades.
   */
  usage: z.object({
    monthlyCapUsd: blankAsUnset(z.coerce.number().positive().optional()),
    /** Fraction of the cap (0-1) at which a warning is appended to the
     * reply, before the cap itself blocks anything. */
    warnThresholdFraction: positiveInt(80).transform((n) => n / 100),
  }),

  model: z.object({
    anthropicApiKey: z.string().default(""),
    main: defaulted("claude-sonnet-5"),
    /**
     * The cheap classifier model — confirmation classification, memory
     * extraction, memory rerank, and the relevance rule (`agent/
     * classifier-readiness.ts`'s header has the full story). Switched from
     * `claude-haiku-4-5-20251001` to an OpenAI model, 2026-08-15, when the
     * Anthropic account behind `ANTHROPIC_API_KEY` could not take payment
     * (a card decline unrelated to this codebase). `gpt-4.1-mini`, not the
     * cheaper `gpt-4o-mini`, because it was the only fast (non-reasoning,
     * sub-1s time-to-first-token) OpenAI model with a real intelligence-
     * index score anywhere near Haiku 4.5's, verified against Artificial
     * Analysis's independent benchmark — every GPT-5-family "mini"/"nano"
     * model scores higher still but carries multi-second-to-90-second
     * latency at every reasoning-effort level checked, disqualifying it for
     * a classifier that runs synchronously inside a live reply. Billed
     * through `openaiApiKey` below, not `anthropicApiKey` — this field only
     * names which model, not which vendor's key pays for it (see
     * `src/index.ts` and `agent/triggers.ts`, the two places that read
     * `openaiApiKey` specifically for this).
     */
    cheap: defaulted("gpt-4.1-mini"),
    /** ADR 0014 — embeddings, voice transcription, and (2026-08-15) the
     * cheap classifiers above. Empty is a supported state for embeddings
     * (recall degrades to full-text plus trigram) but the classifiers
     * degrade further without it — see `classifier-readiness.ts`. */
    openaiApiKey: z.string().default(""),
    /**
     * An optional, dedicated `CLAUDE_CONFIG_DIR` for every `claude-cli`
     * session Anya spawns, overriding whatever `CLAUDE_CONFIG_DIR` the
     * launching process happens to have.
     *
     * `vendor/rocky-proxy/core/src/profile.ts`'s `withClaudeProfile` resolves
     * `CLAUDE_CONFIG_DIR` from the *parent Node process's own environment*
     * when a session's own `SessionOptions.env` doesn't set it — confirmed
     * live 2026-08-14: running `pnpm mock:whatsapp` from inside an
     * interactive coding session let the spawned "Anya" subprocess see that
     * session's own personal config (extra MCP connectors, extra skills),
     * producing confusing, wrong self-reports about her own available
     * tools. `SessionOptions.env` is already public API — `env: {
     * CLAUDE_CONFIG_DIR: config.model.claudeConfigDir }` in `turn.ts`'s and
     * `automation-turn.ts`'s `createSession` calls is enough to win that
     * precedence outright, no vendor change needed.
     *
     * **Deliberately absent-means-unset, not defaulted to an auto-created
     * path**, unlike `workspace.rootDir`. Boot-time provider resolution
     * (`agent/rocky/index.ts`'s `isClaudeCliUsable`) checks `claude auth
     * status` against the *ambient* config dir, not this one — when
     * `ANTHROPIC_API_KEY` is set, that's harmless, since
     * `ClaudeCliAuthController.status()` short-circuits to authenticated
     * from the key alone and never touches the config dir at all (`vendor/
     * rocky-proxy/claude-cli/src/auth.ts:54`), and the same key gets
     * injected into every spawned session's env regardless of
     * `CLAUDE_CONFIG_DIR`. But a deployment authenticated purely via
     * `claude auth login` (no API key) would need this to point at an
     * already-logged-in directory — auto-creating an empty one here would
     * silently break the CLI provider for exactly that deployment shape.
     * If set, point it at a directory that has already been through
     * `CLAUDE_CONFIG_DIR=<dir> claude auth login` (or rely on
     * `ANTHROPIC_API_KEY` instead, which needs no such setup).
     */
    claudeConfigDir: blankAsUnset(z.string().optional()),
  }),

  /**
   * ADR 0009. Only read by `scripts/sync-directory.ts`, never by the main
   * process — but kept in this shared schema rather than a parallel one, so
   * there is still exactly one validated config shape and one reader of
   * `process.env` in the whole codebase.
   */
  /**
   * Plan 0003: `directory/`'s Google Sheets sync pipeline is gone —
   * membership and role management are chat-driven now (`tools/roles/`).
   * This is the one field of the old `directorySync` block that survived,
   * because `lib/phone.ts` (moved out of `directory/` for the same reason)
   * still needs a country to assume when someone types a bare phone number
   * with no country code, and ADR 0009's "keep this deterministic, not a
   * model guess" reasoning applies exactly as much to a chat-typed number
   * as it did to a spreadsheet row.
   */
  phoneDefaultCountry: blankAsUnset(z.string().length(2).default("IN")),
});

export type Config = z.infer<typeof schema>;

function read(env: NodeJS.ProcessEnv) {
  return {
    nodeEnv: env.NODE_ENV,
    logLevel: env.LOG_LEVEL,
    logPretty: env.LOG_PRETTY,
    buildSha: env.ANYA_BUILD_SHA,
    alertCommand: env.ANYA_ALERT_COMMAND,
    healthPingUrl: env.ANYA_HEALTH_PING_URL,
    chapterTimezone: env.CHAPTER_TIMEZONE,
    databaseUrl: env.DATABASE_URL,
    mockDatabaseUrl: env.MOCK_DATABASE_URL,
    organizationSlug: env.ORGANIZATION_SLUG,
    safety: {
      dryRun: env.ANYA_DRY_RUN,
    },
    relevance: {
      enabled: env.ANYA_RELEVANCE_ENABLED,
      threshold: env.ANYA_RELEVANCE_THRESHOLD,
      cooldownMinutes: env.ANYA_RELEVANCE_COOLDOWN_MINUTES,
      volumeThreshold: env.ANYA_RELEVANCE_VOLUME_THRESHOLD,
      volumeWindowMinutes: env.ANYA_RELEVANCE_VOLUME_WINDOW_MINUTES,
      nameKeywordEnabled: env.ANYA_NAME_KEYWORD_TRIGGER_ENABLED,
      nameKeywordCooldownSeconds: env.ANYA_NAME_KEYWORD_COOLDOWN_SECONDS,
      nameKeywordThreshold: env.ANYA_NAME_KEYWORD_THRESHOLD,
    },
    continuation: {
      enabled: env.ANYA_CONTINUATION_ENABLED,
      sameSenderEnabled: env.ANYA_CONTINUATION_SAME_SENDER_ENABLED,
      sameSenderWindowMinutes: env.ANYA_CONTINUATION_SAME_SENDER_WINDOW_MINUTES,
      replyToAnyaEnabled: env.ANYA_CONTINUATION_REPLY_TO_ANYA_ENABLED,
      replyToAnyaThreshold: env.ANYA_CONTINUATION_REPLY_TO_ANYA_THRESHOLD,
    },
    alwaysExtract: {
      enabled: env.ANYA_ALWAYS_EXTRACT_ENABLED,
    },
    multiBubble: {
      enabled: env.ANYA_MULTI_BUBBLE_ENABLED,
      delayMultiplier: env.ANYA_BUBBLE_DELAY_MULTIPLIER,
    },
    messageBatching: {
      debounceMs: env.ANYA_MESSAGE_DEBOUNCE_MS,
      maxWaitMs: env.ANYA_MESSAGE_MAX_WAIT_MS,
    },
    whatsapp: {
      sessionDir: env.WHATSAPP_SESSION_DIR,
      groupJid: env.WHATSAPP_GROUP_JID,
      organiserDmJid: env.ANYA_ORGANISER_DM_JID,
      creatorJids: env.ANYA_CREATOR_JIDS,
      authMethod: env.WHATSAPP_AUTH_METHOD,
      phoneNumber: env.WHATSAPP_PHONE_NUMBER,
      commandPrefix: env.WHATSAPP_COMMAND_PREFIX,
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
    workspace: {
      rootDir: env.ANYA_WORKSPACE_ROOT_DIR,
      quotaBytes: env.ANYA_WORKSPACE_QUOTA_BYTES,
    },
    browser: {
      enabled: env.ANYA_BROWSER_ENABLED,
      idleTimeoutMinutes: env.ANYA_BROWSER_IDLE_TIMEOUT_MINUTES,
      maxConcurrentContexts: env.ANYA_BROWSER_MAX_CONTEXTS,
    },
    writeAllowlist: {
      enabled: env.ANYA_WRITE_ALLOWLIST_ENABLED,
      workspacePathPrefixes: env.ANYA_WRITE_ALLOWLIST_WORKSPACE_PREFIXES,
    },
    broker: {
      encryptionKey: env.BROKER_ENCRYPTION_KEY,
    },
    usage: {
      monthlyCapUsd: env.ANYA_USAGE_MONTHLY_CAP_USD,
      warnThresholdFraction: env.ANYA_USAGE_WARN_THRESHOLD_PERCENT,
    },
    model: {
      anthropicApiKey: env.ANTHROPIC_API_KEY,
      main: env.ANYA_MODEL_MAIN,
      cheap: env.ANYA_MODEL_CHEAP,
      openaiApiKey: env.OPENAI_API_KEY,
      claudeConfigDir: env.ANYA_CLAUDE_CONFIG_DIR,
    },
    phoneDefaultCountry: env.PHONE_DEFAULT_COUNTRY,
  };
}

/** Strip keys whose value is `undefined` so zod `.default()` applies. */
function prune(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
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
