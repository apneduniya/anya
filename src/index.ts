/**
 * Composition root.
 *
 * The **only** place a vendor adapter is selected (AGENTS.md rule 11). Nothing
 * else in the tree branches on which vendor is active; adding one is a new
 * directory plus one line here.
 */
import {
  handleIncomingMessage,
  processTurnForBatch,
  type MessageHandlerDeps,
} from "./agent/handle-message.js";
import { resolveBuildInfo } from "./lib/build-info.js";
import { handleDeletedMessage } from "./agent/handle-delete.js";
import { computeNextAutomationWake, runSchedulerTick } from "./scheduler/tick.js";
import { createSchedulerWaker, type SchedulerWaker } from "./scheduler/waker.js";
import { createR2AttachmentStore, isR2Configured } from "./attachments/r2.js";
import { mintAccessToken } from "./tools/pipedream/client.js";
import { refreshAppToolCache } from "./tools/pipedream/sync.js";
import { createPipedreamAccountSource } from "./tools/pipedream/account-source.js";
import { createBrowserContextRegistry } from "./tools/browser/context-registry.js";
import { createRockyProxy, resolveDefaultProvider } from "./agent/rocky/index.js";
import {
  checkClassifierReadiness,
  type ClassifierReadiness,
} from "./agent/classifier-readiness.js";
import { createMessageVolumeTracker } from "./agent/message-volume.js";
import { createChatMessageQueue } from "./agent/message-queue.js";
import { createMessageBatcher } from "./agent/message-batch.js";
import { buildGroupTriggerSetup } from "./agent/triggers.js";
import { loadConfig, type Config } from "./config/index.js";
import { connect, looksLikeConnectionPooler, type DbHandle, type LockHolder } from "./db/index.js";
import { createOpenAiEmbedder } from "./embeddings/index.js";
import { createOpenAiTranscriber } from "./voice/index.js";
import type { ChapterGroup } from "./identity/groups.js";
import { getChapterGroups, getOrganization, syncGroupParticipants } from "./identity/index.js";
import {
  ConfigError,
  createLogger,
  isValidTimezone,
  systemClock,
  type Logger,
} from "./lib/index.js";
import { createZaileysTransport, toJid, type Jid } from "./transport/index.js";
import type { ProviderId } from "@rocky-proxy/sdk";
import type { SessionFactory } from "./agent/rocky/index.js";

/** Which transport vendor is active — the one literal in the whole codebase. */
const TRANSPORT_VENDOR = "zaileys";

/** Re-assert the Postgres advisory lock this often — see the leader-lock note below. */
const LEADERSHIP_REASSERT_MS = 60_000;

/** How often to refresh WhatsApp admin flags — not per-message; see identity/sync.ts. */
const GROUP_SYNC_INTERVAL_MS = 10 * 60 * 1000;

/** Force-exit if graceful shutdown hasn't completed within this long. */
const SHUTDOWN_WATCHDOG_MS = 10_000;

/** How often the scheduler checks for due automations (plan 0004) — cron
 * granularity is minute-level, so anything finer buys nothing. */
const AUTOMATION_SCHEDULER_INTERVAL_MS = 60 * 1000;

/**
 * Parses one config-supplied JID string, throwing a loud `ConfigError`
 * (rather than silently dropping it) on anything `toJid()` rejects — a
 * malformed value here is a deploy-time config mistake worth failing fast on
 * at startup, not a per-message exception. Shared by every "trusted JID(s)
 * from `.env`" field below (`WHATSAPP_GROUP_JID`, `ANYA_ORGANISER_DM_JID`,
 * `ANYA_CREATOR_JIDS`) so this validation posture can't quietly drift between
 * them the way three independently hand-copied try/catch blocks eventually
 * would. `invalidMessage`/`detailKey` are passed through rather than derived,
 * so each caller keeps its own exact, pre-existing wording and `ConfigError`
 * detail shape.
 */
function parseConfiguredJid(raw: string, invalidMessage: string, detailKey: string): Jid {
  try {
    return toJid(raw);
  } catch (cause) {
    throw new ConfigError(invalidMessage, { [detailKey]: raw }, { cause });
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger({
    level: config.logLevel,
    pretty: config.logPretty,
  });

  if (!isValidTimezone(config.chapterTimezone)) {
    throw new ConfigError("CHAPTER_TIMEZONE is not a valid IANA zone", {
      chapterTimezone: config.chapterTimezone,
    });
  }

  // As early as this can possibly run: it is a pure string test, and it gates
  // a configuration mistake that produces a flapping "another instance holds
  // leadership" restart loop with no second instance anywhere — the shape of a
  // real two-hour outage, 2026-08-21. Leader election needs a session-stable
  // connection, which a transaction pooler does not provide (it does not
  // release the lock when a client disconnects, and it can route a later
  // statement to a different backend).
  //
  // Placed above `resolveDefaultProvider` for the same reason that call's own
  // comment gives for being placed above `connect()`: under `Restart=on-failure`
  // a boot that is going to fail should fail before paying for two `claude`
  // subprocesses and a billed OpenAI request. Measured before moving it — a
  // pooled URL took 10 seconds and one OpenAI call to report a typo, on every
  // restart cycle, forever.
  const poolerVerdict = looksLikeConnectionPooler(config.databaseUrl);
  if (poolerVerdict.kind === "pooled") {
    log.fatal(
      { reason: poolerVerdict.reason },
      "DATABASE_URL points at a connection pooler, which cannot reliably hold the session-scoped advisory lock leader election needs — use the DIRECT endpoint; exiting",
    );
    process.exitCode = 1;
    return;
  }
  if (poolerVerdict.kind === "unknown") {
    // Never fatal: a libpq keyword string is a legitimate way to configure
    // this, and refusing to boot on one would be a worse bug than the one this
    // check exists for. But it must not pass silently as "direct" either.
    log.warn(
      { reason: poolerVerdict.reason },
      "could not tell whether DATABASE_URL points at a connection pooler — leader election needs the DIRECT endpoint; continuing unchecked",
    );
  }

  // ADR 0010/0011: claude-cli + claude only, never codex — constructed once
  // here (the composition root), passed down as a dependency like db/clock,
  // never imported as a module-level singleton (agents/conventions/typescript.md).
  const sessionFactory = createRockyProxy();
  // Resolved once, not hardcoded and not decided per turn: claude-cli if
  // this device has a usable session, else ANTHROPIC_API_KEY directly, else
  // a loud failure right here at boot rather than a confusing one on the
  // first real message (rocky/index.ts).
  //
  // Deliberately *before* `connect()`: this spawns `claude --version` and
  // `claude auth status` (up to 15s each) and needs nothing from the
  // database. Running it after the connection was opened bought nothing and
  // cost two real things — a throw here left an open pooled connection behind
  // (see `start`'s note on why that is the worst failure shape available to
  // this process), and a non-leader in a rolling restart paid for both
  // subprocesses before discovering it wasn't the leader.
  const provider = await resolveDefaultProvider(
    config.model.anthropicApiKey,
    log,
    config.model.claudeConfigDir ?? null,
  );

  // Non-fatal, unlike the provider check above: a deployment with no usable
  // API key still replies, it just cannot learn or accept a confirmation. Said
  // loudly at boot so that degraded mode is a choice rather than a discovery.
  // Captured, not discarded. Every earlier consumer of the cheap model failed
  // CLOSED when the key was unusable — no memory written, no confirmation
  // approvable — so throwing the verdict away was harmless. The name-mention
  // judge fails OPEN by design (a classifier outage must not be able to mute
  // her), which makes an unusable key qualitatively different: it would answer
  // *every* message containing her name, for the life of the process, with no
  // volume cap on that rule. The probe already knows; it just has to be asked.
  const classifierReadiness = await checkClassifierReadiness(
    { apiKey: config.model.openaiApiKey, model: config.model.cheap },
    { log },
  );

  const handle = connect(config.databaseUrl);
  // Everything past this point must release the connection on the way out,
  // success or failure. postgres.js connects lazily and holds the socket open
  // with `max: 1` and no idle timeout, so once a query has run, an escaping
  // throw does *not* end the process: `process.exitCode = 1` never takes
  // effect, the event loop never drains, and the instance sits alive still
  // holding `pg_try_advisory_lock(LEADER_LOCK_KEY)`. No replacement can then
  // acquire leadership, and no supervisor restarts it, because nothing
  // exited. `scripts/seed-organization.ts` and `scripts/sync-directory.ts`
  // already use this shape; this file did not.
  try {
    await start({ config, log, handle, sessionFactory, provider, classifierReadiness });
  } catch (error: unknown) {
    await handle.close();
    throw error;
  }
}

interface StartDeps {
  readonly config: Config;
  readonly log: Logger;
  readonly handle: DbHandle;
  readonly sessionFactory: SessionFactory;
  readonly provider: ProviderId;
  /** The boot probe's verdict on the cheap model, threaded through rather than
   * discarded: the name-mention judge fails open, so only a verified-working key
   * may build one. */
  readonly classifierReadiness: ClassifierReadiness;
}

async function start({
  config,
  log,
  handle,
  sessionFactory,
  provider,
  classifierReadiness,
}: StartDeps): Promise<void> {
  const { db, acquireLeadership, holdsLeadership, describeLockHolder, close } = handle;

  /**
   * The holder for a log line, or null. Deliberately not `.catch(() => null)`:
   * that collapses "the diagnostic query failed" into "nobody holds the lock",
   * which is the single most misleading thing this particular log line could
   * say — a refusal reporting `holder: null` would claim the lock is both taken
   * and free at once, in the exact situation (2026-08-21) where the operator is
   * relying on it. A failure here is logged as a failure.
   */
  const readLockHolder = async (): Promise<LockHolder | null> => {
    try {
      return await describeLockHolder();
    } catch (err: unknown) {
      log.error(
        { err },
        "could not read who holds the leadership lock — the refusal below has no holder detail",
      );
      return null;
    }
  };

  if (!(await acquireLeadership())) {
    // The holder's own identity, because "another instance holds leadership"
    // on its own is not diagnosable: it reads as "a second Anya is running"
    // when the real cause may be a *leaked* lock with no process behind it at
    // all. A `client` of 127.0.0.1 means a pooler is in the path — see
    // `db/index.ts`'s module comment.
    const holder = await readLockHolder();
    log.error({ holder }, "another instance holds leadership; exiting");
    await close();
    process.exitCode = 1;
    return;
  }

  // `pg_try_advisory_lock` answering `true` is not proof that *this* connection
  // holds the lock — behind a transaction pooler it lands on some pooled
  // backend and leaks there. Refusing to boot is the right call rather than
  // running with leader election that silently does nothing: two Anyas in one
  // WhatsApp group is exactly what the lock exists to prevent.
  if (!(await holdsLeadership())) {
    const holder = await readLockHolder();
    log.fatal(
      { holder },
      "took the leadership lock but this connection does not hold it — the most likely cause by far is that DATABASE_URL points at a connection pooler (Neon's `-pooler` endpoint, PgBouncer, or similar), which leader election cannot use; exiting",
    );
    await close();
    process.exitCode = 1;
    return;
  }

  // `commit` is here so "which build is actually running" is answerable from
  // the logs alone. It was not, and that is what let a read-receipt bug look
  // unfixed for five days after its fix had merged — the fix was correct on
  // `main` and the only real question was whether the live instance was on
  // that commit, which nothing reported. See `lib/build-info.ts`.
  const build = resolveBuildInfo(config.buildSha ?? null);
  log.info(
    {
      nodeEnv: config.nodeEnv,
      chapterTimezone: config.chapterTimezone,
      dryRun: config.safety.dryRun,
      commit: build.sha,
      commitSource: build.source,
    },
    "anya: leadership acquired",
  );

  if (config.safety.dryRun) log.warn("ANYA_DRY_RUN is on — nothing will be sent");
  // Same absent-means-disabled posture Notion used to have: an unconfigured
  // deployment logs once, at boot, rather than every turn silently reaching
  // for a broker that was never set up.
  if (!config.pipedream.clientId)
    log.warn(
      "PIPEDREAM_CLIENT_ID is not set — Anya will have no third-party app tools at all (Notion, Calendar, and everything else now route through Pipedream, plan 0003)",
    );

  // Same absent-means-disabled posture as Notion above — an unconfigured
  // deployment logs once, at boot, and simply never captures attachments,
  // rather than every single inbound message silently failing to capture
  // with no explanation anywhere.
  const r2Config = {
    accountId: config.attachments.r2AccountId,
    accessKeyId: config.attachments.r2AccessKeyId,
    secretAccessKey: config.attachments.r2SecretAccessKey,
    bucketName: config.attachments.r2BucketName,
    endpoint: config.attachments.r2Endpoint,
  };
  const attachmentStore = isR2Configured(r2Config) ? createR2AttachmentStore(r2Config) : null;
  if (attachmentStore === null) {
    log.warn(
      "R2 attachment storage is not fully configured — inbound images/documents/etc. will not be captured for the chat archive",
    );
  }

  // Resolved once at boot, not per message: a malformed WHATSAPP_GROUP_JID is a
  // config mistake worth failing fast on, not a per-message exception (an
  // *empty* value is different — that's discovery mode, handled inside the
  // onMessage handler below, not an error).
  let configuredGroupJid: Jid | null = null;
  if (config.whatsapp.groupJid) {
    configuredGroupJid = parseConfiguredJid(
      config.whatsapp.groupJid,
      "WHATSAPP_GROUP_JID is not a valid WhatsApp JID",
      "groupJid",
    );
  }

  let configuredOrganiserDmJid: Jid | null = null;
  if (config.whatsapp.organiserDmJid) {
    configuredOrganiserDmJid = parseConfiguredJid(
      config.whatsapp.organiserDmJid,
      "ANYA_ORGANISER_DM_JID is not a valid WhatsApp JID",
      "organiserDmJid",
    );
  }

  // Same validation posture as `configuredOrganiserDmJid` above, applied to
  // each entry — an invalid JID here is a config mistake worth failing loud
  // on at startup, not silently dropping the one entry that's wrong.
  const configuredCreatorJids = new Set<Jid>(
    config.whatsapp.creatorJids.map((raw) =>
      parseConfiguredJid(raw, "ANYA_CREATOR_JIDS contains a JID that is not valid", "creatorJid"),
    ),
  );

  // ADR 0008: one organization per deployment, found without being named
  // unless ORGANIZATION_SLUG disambiguates. `null` means `pnpm seed:org`
  // hasn't run yet — not fatal, just "nobody gets any capabilities until it
  // does" (identity/access.ts's resolveAccess handles that directly).
  const organization = await getOrganization(db, config.organizationSlug);
  if (organization === null) {
    log.warn(
      "no organization seeded yet — run `pnpm seed:org <profile path>`; everyone but the organiser DM and any configured ANYA_CREATOR_JIDS gets no capabilities until then",
    );
  } else {
    log.info({ organization: organization.slug }, "anya: organization loaded");
  }

  // ADR 0013: `chapter_groups` (seeded via an org profile's `groups` list)
  // replaces a single `WHATSAPP_GROUP_JID` — but the env var still works as
  // a fallback single group, additive with whatever the profile seeded,
  // specifically so a fresh deployment can still do initial group-JID
  // discovery before `pnpm seed:org` has ever run (organization === null,
  // so there's nothing in `chapter_groups` to read yet).
  const configuredGroups = new Map<string, ChapterGroup>(
    organization ? await getChapterGroups(db, organization.id, log) : [],
  );
  if (configuredGroupJid !== null && !configuredGroups.has(configuredGroupJid)) {
    configuredGroups.set(configuredGroupJid, {
      jid: configuredGroupJid,
      label: "Main Group (WHATSAPP_GROUP_JID)",
      domainId: null,
      audienceTiers: [],
    });
  }

  // ADR 0007: file-based session storage. The `AuthStoreConfig` union exists
  // so switching to the Postgres-backed variant later is a one-line change
  // here plus one function in transport/zaileys/client.ts — never a rewrite.
  const transport = createZaileysTransport(
    {
      authMethod: config.whatsapp.authMethod,
      ...(config.whatsapp.phoneNumber !== undefined
        ? { phoneNumber: config.whatsapp.phoneNumber }
        : {}),
      authStore: { kind: "file", dir: config.whatsapp.sessionDir },
      commandPrefix: config.whatsapp.commandPrefix,
    },
    { log },
  );

  const { rules: groupTriggerRules, volumeTracker } = await buildGroupTriggerSetup(config, {
    classifierReadiness,
    clock: systemClock,
    log,
    db,
  });

  // ADR 0014: the only place an embedding vendor is chosen. `null` when
  // OPENAI_API_KEY is unset, which degrades recall to full-text plus trigram
  // rather than failing — the pre-embedding behaviour.
  const embedder =
    config.model.openaiApiKey.length > 0
      ? createOpenAiEmbedder({ apiKey: config.model.openaiApiKey }, { log })
      : null;

  // Plan 0005 Phase 8 (voice-note transcription) — same absent-means-
  // degraded posture as `embedder` above, and the same OpenAI credential:
  // `null` here means `turn.ts`'s `resolveVoiceNote` reports every voice
  // note as unable to transcribe rather than failing the whole turn.
  const transcriber =
    config.model.openaiApiKey.length > 0
      ? createOpenAiTranscriber({ apiKey: config.model.openaiApiKey }, { log })
      : null;

  // Plan 0005 Phase 6, PR1: the one place the Pipedream adapter is
  // constructed (AGENTS.md rule 11) — everything downstream of
  // `messageHandlerDeps` reaches it only through the vendor-agnostic
  // `McpAccountSource` port, never a `PipedreamConfig` or a bearer token
  // directly (except `tools/connections/server.ts`'s own connect flow,
  // which stays deliberately Pipedream-aware — see `tools/accounts/
  // types.ts`'s header note).
  const pipedreamConfig = config.pipedream.clientId
    ? {
        clientId: config.pipedream.clientId,
        clientSecret: config.pipedream.clientSecret,
        projectId: config.pipedream.projectId,
        environment: config.pipedream.environment,
      }
    : null;
  const mcpAccountSource = pipedreamConfig
    ? createPipedreamAccountSource(
        pipedreamConfig,
        mintAccessToken,
        refreshAppToolCache,
        systemClock,
        config.nodeEnv,
        log,
      )
    : null;

  // The scheduler: a coarse poll as the durability net (unchanged cadence —
  // catches process restarts and anything a dynamic wake-up missed), plus a
  // dynamic wake-up for precision (`scheduler/waker.ts`) — researched against
  // how Temporal/BullMQ/Agenda.js and OpenClaw's own `croner`-based scheduler
  // all solve this before building it (2026-08-20). `null` when no
  // organization is configured — there is nothing to schedule yet, the same
  // gate this block has always used. Constructed here, before
  // `messageHandlerDeps`, so both the message-handling path (a `watch`
  // trigger match) and `tools/automations/server.ts`'s `create_automation`
  // can reach the same one process-lifetime instance.
  let scheduleWaker: SchedulerWaker | null = null;
  if (organization) {
    const orgId = organization.id;
    const runTick = (): void => {
      void runSchedulerTick({
        db,
        clock: systemClock,
        log,
        sessionFactory,
        mainModel: config.model.main,
        provider,
        whatsapp: transport,
        organizationId: orgId,
        claudeConfigDir: config.model.claudeConfigDir ?? null,
        chapterTimezone: config.chapterTimezone,
        usageMonthlyCapUsd: config.usage.monthlyCapUsd,
        usageWarnThresholdFraction: config.usage.warnThresholdFraction,
      })
        .catch((err: unknown) => {
          log.error({ err }, "scheduler tick failed");
        })
        .then(async () => {
          // Re-arm after every tick — whatever just fired (or a schedule
          // created since the last arm) may have changed what's soonest due.
          // Errors here are non-fatal: worst case, the next coarse poll
          // (`AUTOMATION_SCHEDULER_INTERVAL_MS`) still catches it.
          const next = await computeNextAutomationWake(db, orgId).catch((err: unknown) => {
            log.error({ err }, "failed to compute the scheduler's next wake-up");
            return null;
          });
          if (next) scheduleWaker?.wakeAt(next);
        });
    };
    scheduleWaker = createSchedulerWaker({
      clock: systemClock,
      log,
      onWake: runTick,
    });

    log.info(
      { intervalMs: AUTOMATION_SCHEDULER_INTERVAL_MS },
      "anya: automation scheduler enabled",
    );
    // Fixes a real, disclosed gap: without this, the very first tick never
    // ran until a full `AUTOMATION_SCHEDULER_INTERVAL_MS` after boot — a
    // one-shot automation due one second after a restart used to wait up to
    // a minute for no reason. `identity/sync.ts`'s group-participant sync
    // just below already gets this right; the scheduler never did.
    runTick();
    const schedulerTimer = setInterval(runTick, AUTOMATION_SCHEDULER_INTERVAL_MS);
    schedulerTimer.unref();
  }

  const messageQueue = createChatMessageQueue();
  // Forward-referenced: `messageBatcher`'s flush callback needs the full,
  // final `messageHandlerDeps` (for `processTurnForBatch`), but a natural
  // debounce-timeout flush can only ever fire after this whole composition
  // function has finished running and `messageHandlerDeps` is fully
  // assigned below — never synchronously, during this same construction.
  let messageHandlerDeps: MessageHandlerDeps;
  const messageBatcher = createMessageBatcher(
    config.messageBatching.debounceMs,
    config.messageBatching.maxWaitMs,
    (group) => {
      const last = group.at(-1);
      // `createMessageBatcher` never flushes an empty group, so this is a type
      // guard rather than a reachable branch. It logs before returning because
      // the messages in a flushed group have already been recorded by then: a
      // bare `return` would drop a turn with no trace, which is worse than the
      // TypeError the previous `!` would have thrown.
      if (!last) {
        log.error(
          { batchSize: group.length },
          "batcher flushed an empty group — dropping the turn",
        );
        return;
      }
      const chatId = last.message.chatId;
      void messageQueue
        .enqueue(chatId, () => processTurnForBatch(messageHandlerDeps, group))
        .catch((err: unknown) => {
          log.error({ err, chatId }, "agent turn failed (batched flush)");
        });
    },
  );

  // One real instance for the whole process, never per turn — see
  // `tools/browser/context-registry.ts`'s own header for the "the browser
  // tab keeps closing" bug this exists to close. Constructed unconditionally
  // (cheap — nothing here launches a real Chromium process until a turn
  // actually acquires one) rather than gated on `config.browser.enabled`, so
  // flipping that flag on later needs no other wiring change.
  const browserContextRegistry = createBrowserContextRegistry({
    clock: systemClock,
    log,
    idleTimeoutMs: config.browser.idleTimeoutMinutes * 60_000,
    maxConcurrentContexts: config.browser.maxConcurrentContexts,
  });

  messageHandlerDeps = {
    db,
    clock: systemClock,
    log,
    sessionFactory,
    transport,
    sourceVendor: TRANSPORT_VENDOR,
    organization,
    configuredGroups,
    configuredOrganiserDmJid,
    configuredCreatorJids,
    pipedream: pipedreamConfig,
    mintPipedreamToken: mintAccessToken,
    mcpAccountSource,
    defaultCountry: config.phoneDefaultCountry,
    embedder,
    transcriber,
    mainModel: config.model.main,
    provider,
    // Despite the name, this pays through OpenAI (`openaiApiKey`), not
    // Anthropic — see `config/index.ts`'s `model.cheap` doc comment for why.
    // Also threaded to memory extraction and rerank inside `turn.ts`, which
    // reuse this same config rather than each reading `config.model.*` again.
    confirmationClassifier: {
      apiKey: config.model.openaiApiKey,
      model: config.model.cheap,
    },
    groupTriggerRules,
    volumeTracker,
    messageQueue,
    messageBatcher,
    // A rolling 24-hour window per contact. Generous enough that a real
    // conversation never notices it, small enough that a stuck client or a
    // bored member cannot open unbounded sessions overnight.
    dmVolumeTracker: createMessageVolumeTracker(24 * 60 * 60_000),
    maxDmTurnsPerWindow: 60,
    dryRun: config.safety.dryRun,
    writeAllowlist: config.writeAllowlist,
    attachmentStore,
    workspaceBaseDir: config.workspace.rootDir,
    workspaceQuotaBytes: config.workspace.quotaBytes,
    browserEnabled: config.browser.enabled,
    browserContextRegistry,
    claudeConfigDir: config.model.claudeConfigDir ?? null,
    whatsappSessionDir: config.whatsapp.sessionDir,
    brokerEncryptionKey: config.broker.encryptionKey,
    chapterTimezone: config.chapterTimezone,
    usageMonthlyCapUsd: config.usage.monthlyCapUsd,
    usageWarnThresholdFraction: config.usage.warnThresholdFraction,
    multiBubbleEnabled: config.multiBubble.enabled,
    bubbleDelayMultiplier: config.multiBubble.delayMultiplier,
    scheduleWaker,
    alwaysExtractEnabled: config.alwaysExtract.enabled,
  };

  transport.onMessage((message) => {
    handleIncomingMessage(messageHandlerDeps, message);
  });

  const deleteHandlerDeps = { db, clock: systemClock, log };
  transport.onDelete((event) => {
    void handleDeletedMessage(deleteHandlerDeps, event);
  });

  await transport.start(); // after the listener is attached — no message dropped between construction and first `connected`
  log.info(
    { transportVendor: TRANSPORT_VENDOR },
    "anya: transport started — message handling is live",
  );

  if (configuredGroups.size > 0) {
    // Every configured group, not just one — each group's own admin flags
    // matter (ADR 0013 multi-group support). `toJid` re-validates each JID
    // read back from `chapter_groups`: DB data is external input too.
    const runGroupSync = (): void => {
      for (const jid of configuredGroups.keys()) {
        try {
          void syncGroupParticipants(transport, db, systemClock, toJid(jid), log).catch(
            (err: unknown) => {
              log.error({ err, groupJid: jid }, "group participant sync failed");
            },
          );
        } catch (err: unknown) {
          log.error({ err, groupJid: jid }, "group JID from chapter_groups failed validation");
        }
      }
    };
    log.info(
      { groupCount: configuredGroups.size, intervalMs: GROUP_SYNC_INTERVAL_MS },
      "anya: group participant sync enabled",
    );
    runGroupSync();
    const syncTimer = setInterval(runGroupSync, GROUP_SYNC_INTERVAL_MS);
    syncTimer.unref();
  }

  let shuttingDown = false;
  // Assigned further down, where the re-assert it drives is defined; declared
  // here because `shutdown` has to be able to stop it. `transport.stop()` alone
  // can take up to SHUTDOWN_WATCHDOG_MS, which is long enough for a 60s tick to
  // land mid-shutdown.
  let leadershipTimer: NodeJS.Timeout | undefined;
  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "shutting down");
    const watchdog = setTimeout(() => {
      log.fatal("shutdown watchdog fired — forcing exit");
      process.exit(1);
    }, SHUTDOWN_WATCHDOG_MS);
    watchdog.unref();
    if (leadershipTimer !== undefined) clearInterval(leadershipTimer);
    scheduleWaker?.stop();
    await transport.stop();
    // Every live Chromium context now genuinely outlives a single turn
    // (2026-08-22) — closing them here, once, at real process shutdown is
    // what keeps a restart from leaking a browser process per scope that
    // happened to be mid-conversation.
    await browserContextRegistry.closeAll();
    await close();
    clearTimeout(watchdog);
    process.exit(exitCode);
  };

  /** Every shutdown trigger below is a `void`ed promise. Without this, a
   * rejection from `transport.stop()` or `close()` becomes an unhandled
   * rejection — which Node ≥15 turns into an uncaught exception — so the
   * process would die mid-shutdown instead of reaching the watchdog that
   * exists to force the exit cleanly. */
  const runShutdown = (signal: string, exitCode = 0): void => {
    void shutdown(signal, exitCode).catch((err: unknown) => {
      log.fatal({ err, signal }, "shutdown failed — forcing exit");
      process.exit(1);
    });
  };

  // Defense against reconciliation.md case 9's real failure mode: db/index.ts
  // holds the advisory lock on a single (max: 1) connection; if Neon idle-drops
  // it and postgres.js transparently reconnects, the lock is silently released
  // while this process keeps its WhatsApp socket open.
  //
  // This must ask "do I hold it" (`holdsLeadership`), never "may I have it"
  // (`acquireLeadership`). `pg_try_advisory_lock` is re-entrant, so re-asking
  // succeeds both when nothing changed *and* when the connection was replaced
  // and this call merely took a fresh lock on the new backend — it reports
  // health in precisely the case it exists to detect, while stacking one more
  // lock count every tick. Holder introspection has neither problem.
  //
  // A replaced connection is recoverable and ordinary (an idle drop, a Neon
  // compute restart); another instance genuinely holding the lock is not.
  // Re-acquiring tells the two apart, so a reconnect no longer costs a restart.
  const reassertLeadership = async (): Promise<void> => {
    // A tick already in flight when shutdown began must not re-take the lock
    // after this process has committed to exiting — it would hand a fresh
    // advisory lock to a dying instance and race `close()` for it, while the
    // replacement is already trying to acquire.
    if (shuttingDown) return;
    if (await holdsLeadership()) return;

    log.warn(
      "leadership lock is not held by this connection — the database connection was replaced; re-acquiring",
    );

    if (!(await acquireLeadership())) {
      const holder = await readLockHolder();
      log.fatal({ holder }, "lost leadership — another instance may be running; shutting down");
      // Non-zero: losing the lock is a fault, and reporting success to a
      // supervisor here would suppress the restart this needs.
      runShutdown("lock-lost", 1);
      return;
    }

    if (!(await holdsLeadership())) {
      // Deliberately *not* fatal, and deliberately not blamed on a pooler.
      // postgres.js can silently replace the backend between two consecutive
      // awaits — new pid, no rejection — so this state is reachable on a
      // perfectly correct DIRECT url that simply reconnected twice in a row.
      // Shutting down here with "DATABASE_URL points at a connection pooler"
      // would send an operator to change a line that is already right, which
      // is the exact misdirection this whole change exists to remove. The
      // boot-time check is where that diagnosis belongs; here, the next tick
      // is a better judge than this one.
      log.warn(
        "re-took the leadership lock but could not confirm this connection holds it — rechecking on the next tick",
      );
      return;
    }

    log.info("leadership re-acquired after the database connection was replaced");
  };

  // The `.catch` is load-bearing: these queries are the ones most likely to hit
  // a transient network error, and an unhandled rejection here would kill the
  // process from inside the very timer whose purpose is surviving connection
  // drops. A failed *check* is not the same as a lost lock — log it and let the
  // next tick decide.
  leadershipTimer = setInterval(() => {
    void reassertLeadership().catch((err: unknown) => {
      log.error({ err }, "leadership re-assert failed — will retry on the next tick");
    });
  }, LEADERSHIP_REASSERT_MS);
  leadershipTimer.unref();

  process.once("SIGINT", () => runShutdown("SIGINT"));
  process.once("SIGTERM", () => runShutdown("SIGTERM"));

  // TODO(build order, docs/architecture.md §9): transport/ + trigger gate +
  // identity/ + agent/ + Pipedream MCP (tools/pipedream/, tools/connections/,
  // tools/automations/) done (phases 2-4, plans 0003-0004) → scheduler/ +
  // rules/. social/publish/, social/listen/, and insights/ were removed
  // entirely 2026-08-14 — see AGENTS.md's note — in favour of going through a
  // real Pipedream connection directly.
}

main().catch((error: unknown) => {
  // Config and boot failures must be loud and fatal.
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
});
