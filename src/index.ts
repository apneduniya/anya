/**
 * Composition root.
 *
 * The **only** place a vendor adapter is selected (AGENTS.md rule 11). Nothing
 * else in the tree branches on which vendor is active; adding one is a new
 * directory plus one line here.
 */
import { createRockyProxy } from "./agent/rocky/index.js";
import { runTurn } from "./agent/turn.js";
import { loadConfig } from "./config/index.js";
import { connect } from "./db/index.js";
import {
  getOrganization,
  isTriggered,
  resolveAccess,
  syncGroupParticipants,
} from "./identity/index.js";
import {
  ConfigError,
  createLogger,
  isValidTimezone,
  systemClock,
} from "./lib/index.js";
import {
  createZaileysTransport,
  recordInboundMessage,
  toJid,
  type Jid,
} from "./transport/index.js";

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

  transport.onMessage((message) => {
    void recordInboundMessage(db, systemClock, message, TRANSPORT_VENDOR).catch(
      (err: unknown) => {
        log.error(
          { err, chatId: message.chatId },
          "failed to record inbound message",
        );
      },
    );

    if (configuredGroupJid === null) {
      log.warn(
        { chatId: message.chatId, isGroup: message.isGroup },
        "discovery mode: no WHATSAPP_GROUP_JID set — set this env var to the chatId above, then restart",
      );
      return;
    }

    // docs/architecture.md §5 steps 2-3: the trigger gate, then access
    // resolution. Anya only ever reacts within the configured group or the
    // pre-configured organiser DM — anything else gets silence, matching an
    // unrecognised sender's empty capability set (identity/access.ts),
    // enforced formally by agent/'s capability→tool mapping (ADR 0011 §3).
    const isFromConfiguredGroup =
      message.isGroup && message.chatId === configuredGroupJid;
    const isFromOrganiserDm =
      !message.isGroup &&
      configuredOrganiserDmJid !== null &&
      message.chatId === configuredOrganiserDmJid;

    if (!isFromConfiguredGroup && !isFromOrganiserDm) return;
    if (!isTriggered(message)) return;

    void (async () => {
      // No domainId here: nothing yet tags a message to a domain, so only
      // org-wide grants (and the organiser-DM bypass) can ever apply at this
      // phase — see identity/capabilities.ts's doc comment on domain scoping.
      const capabilities = await resolveAccess(db, {
        isFromOrganiserDm,
        organization,
        contactJid: message.senderJid,
      });

      if (message.text === null) return; // nothing for the model to respond to

      const result = await runTurn(
        {
          db,
          clock: systemClock,
          log,
          sessionFactory,
          organizationId: organization?.id ?? null,
          notion: { token: config.notion.token },
          mainModel: config.model.main,
          confirmationClassifier: {
            apiKey: config.model.anthropicApiKey,
            model: config.model.cheap,
          },
          dryRun: config.safety.dryRun,
        },
        {
          senderJid: message.senderJid,
          chatId: message.chatId,
          text: message.text,
          capabilities,
        },
      );

      if (result.isError) {
        log.error({ chatId: message.chatId }, "agent: turn ended in error");
      }
      if (result.replyText === null) return;

      if (config.safety.dryRun) {
        log.info(
          { chatId: message.chatId, replyText: result.replyText },
          "dryRun: would reply",
        );
        return;
      }
      await transport.send(message.chatId, result.replyText);
    })().catch((err: unknown) => {
      log.error({ err, chatId: message.chatId }, "agent turn failed");
    });
  });

  await transport.start(); // after the listener is attached — no message dropped between construction and first `connected`

  if (configuredGroupJid !== null) {
    const runGroupSync = (): void => {
      void syncGroupParticipants(
        transport,
        db,
        systemClock,
        configuredGroupJid,
      ).catch((err: unknown) => {
        log.error({ err }, "group participant sync failed");
      });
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
