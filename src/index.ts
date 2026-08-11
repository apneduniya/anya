/**
 * Composition root.
 *
 * The **only** place a vendor adapter is selected (AGENTS.md rule 11). Nothing
 * else in the tree branches on which vendor is active; adding one is a new
 * directory plus one line here.
 */
import { handleIncomingMessage } from "./agent/handle-message.js";
import {
  createRockyProxy,
  resolveDefaultProvider,
} from "./agent/rocky/index.js";
import { buildGroupTriggerSetup } from "./agent/triggers.js";
import { loadConfig } from "./config/index.js";
import { connect } from "./db/index.js";
import type { ChapterGroup } from "./identity/groups.js";
import {
  getChapterGroups,
  getOrganization,
  syncGroupParticipants,
} from "./identity/index.js";
import {
  ConfigError,
  createLogger,
  isValidTimezone,
  systemClock,
} from "./lib/index.js";
import { createZaileysTransport, toJid, type Jid } from "./transport/index.js";

/** Which transport vendor is active — the one literal in the whole codebase. */
const TRANSPORT_VENDOR = "zaileys";

/** Re-assert the Postgres advisory lock this often — see the leader-lock note below. */
const LEADERSHIP_REASSERT_MS = 60_000;

/** How often to refresh WhatsApp admin flags — not per-message; see identity/sync.ts. */
const GROUP_SYNC_INTERVAL_MS = 10 * 60 * 1000;

/** Force-exit if graceful shutdown hasn't completed within this long. */
const SHUTDOWN_WATCHDOG_MS = 10_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger({
    level: config.logLevel,
    pretty: config.nodeEnv === "development",
  });

  if (!isValidTimezone(config.chapterTimezone)) {
    throw new ConfigError("CHAPTER_TIMEZONE is not a valid IANA zone", {
      chapterTimezone: config.chapterTimezone,
    });
  }

  const { db, acquireLeadership, close } = connect(config.databaseUrl);

  // ADR 0010/0011: claude-cli + claude only, never codex — constructed once
  // here (the composition root), passed down as a dependency like db/clock,
  // never imported as a module-level singleton (agents/conventions/typescript.md).
  const sessionFactory = createRockyProxy();
  // Resolved once, not hardcoded and not decided per turn: claude-cli if
  // this device has a usable session, else ANTHROPIC_API_KEY directly, else
  // a loud failure right here at boot rather than a confusing one on the
  // first real message (rocky/index.ts).
  const provider = await resolveDefaultProvider(
    config.model.anthropicApiKey,
    log,
  );

  if (!(await acquireLeadership())) {
    log.error("another instance holds leadership; exiting");
    await close();
    process.exitCode = 1;
    return;
  }

  log.info(
    {
      nodeEnv: config.nodeEnv,
      chapterTimezone: config.chapterTimezone,
      dryRun: config.safety.dryRun,
      shadowMode: config.safety.shadowMode,
    },
    "anya: leadership acquired",
  );

  if (config.safety.dryRun)
    log.warn("ANYA_DRY_RUN is on — nothing will be sent");
  if (config.safety.shadowMode)
    log.warn("ANYA_SHADOW_MODE is on — proactive output goes to DM");

  // Resolved once at boot, not per message: a malformed WHATSAPP_GROUP_JID is a
  // config mistake worth failing fast on, not a per-message exception (an
  // *empty* value is different — that's discovery mode, handled inside the
  // onMessage handler below, not an error).
  let configuredGroupJid: Jid | null = null;
  if (config.whatsapp.groupJid) {
    try {
      configuredGroupJid = toJid(config.whatsapp.groupJid);
    } catch (cause) {
      throw new ConfigError(
        "WHATSAPP_GROUP_JID is not a valid WhatsApp JID",
        { groupJid: config.whatsapp.groupJid },
        { cause },
      );
    }
  }

  let configuredOrganiserDmJid: Jid | null = null;
  if (config.whatsapp.organiserDmJid) {
    try {
      configuredOrganiserDmJid = toJid(config.whatsapp.organiserDmJid);
    } catch (cause) {
      throw new ConfigError(
        "ANYA_ORGANISER_DM_JID is not a valid WhatsApp JID",
        { organiserDmJid: config.whatsapp.organiserDmJid },
        { cause },
      );
    }
  }

  // ADR 0008: one organization per deployment, found without being named
  // unless ORGANIZATION_SLUG disambiguates. `null` means `pnpm seed:org`
  // hasn't run yet — not fatal, just "nobody gets any capabilities until it
  // does" (identity/access.ts's resolveAccess handles that directly).
  const organization = await getOrganization(db, config.organizationSlug);
  if (organization === null) {
    log.warn(
      "no organization seeded yet — run `pnpm seed:org <profile path>`; everyone but the organiser DM gets no capabilities until then",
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
    organization ? await getChapterGroups(db, organization.id) : [],
  );
  if (
    configuredGroupJid !== null &&
    !configuredGroups.has(configuredGroupJid)
  ) {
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

  const { rules: groupTriggerRules, volumeTracker } = buildGroupTriggerSetup(
    config,
    { clock: systemClock, log },
  );

  const messageHandlerDeps = {
    db,
    clock: systemClock,
    log,
    sessionFactory,
    transport,
    sourceVendor: TRANSPORT_VENDOR,
    organization,
    configuredGroups,
    configuredOrganiserDmJid,
    notion: { token: config.notion.token },
    mainModel: config.model.main,
    provider,
    confirmationClassifier: {
      apiKey: config.model.anthropicApiKey,
      model: config.model.cheap,
    },
    groupTriggerRules,
    volumeTracker,
    dryRun: config.safety.dryRun,
  };

  transport.onMessage((message) => {
    handleIncomingMessage(messageHandlerDeps, message);
  });

  await transport.start(); // after the listener is attached — no message dropped between construction and first `connected`

  if (configuredGroups.size > 0) {
    // Every configured group, not just one — each group's own admin flags
    // matter (ADR 0013 multi-group support). `toJid` re-validates each JID
    // read back from `chapter_groups`: DB data is external input too.
    const runGroupSync = (): void => {
      for (const jid of configuredGroups.keys()) {
        try {
          void syncGroupParticipants(
            transport,
            db,
            systemClock,
            toJid(jid),
          ).catch((err: unknown) => {
            log.error({ err, groupJid: jid }, "group participant sync failed");
          });
        } catch (err: unknown) {
          log.error(
            { err, groupJid: jid },
            "group JID from chapter_groups failed validation",
          );
        }
      }
    };
    runGroupSync();
    const syncTimer = setInterval(runGroupSync, GROUP_SYNC_INTERVAL_MS);
    syncTimer.unref();
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "shutting down");
    const watchdog = setTimeout(() => {
      log.fatal("shutdown watchdog fired — forcing exit");
      process.exit(1);
    }, SHUTDOWN_WATCHDOG_MS);
    watchdog.unref();
    await transport.stop();
    await close();
    clearTimeout(watchdog);
    process.exit(0);
  };

  // Defense against reconciliation.md case 9's real failure mode: db/index.ts
  // holds the advisory lock on a single (max: 1) connection; if Neon idle-drops
  // it and postgres.js transparently reconnects, the lock is silently released
  // while this process keeps its WhatsApp socket open. A periodic re-check
  // treats a failed re-assert as fatal rather than running headless — this
  // needs empirical confirmation against Neon's actual idle-connection
  // behaviour, not just this design guess.
  const leadershipTimer = setInterval(() => {
    void acquireLeadership().then((stillLeader) => {
      if (!stillLeader) {
        log.fatal(
          "lost leadership — another instance may be running; shutting down",
        );
        void shutdown("lock-lost");
      }
    });
  }, LEADERSHIP_REASSERT_MS);
  leadershipTimer.unref();

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  // TODO(build order, docs/architecture.md §9): transport/ + trigger gate +
  // identity/ + agent/ + Notion MCP done (phases 2-4) → social/publish/
  // (X first) → social/listen/ + insights/ → scheduler/ + rules/
}

main().catch((error: unknown) => {
  // Config and boot failures must be loud and fatal.
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
});
