#!/usr/bin/env node
/**
 * A terminal REPL that mimics real WhatsApp closely enough to exercise
 * Anya's full pipeline end to end with no phone, no WhatsApp account, and
 * no `zaileys` session at all — only the transport is mocked
 * (`src/transport/mock/`). Everything else is real: `identity/`'s trigger
 * gate and capability resolution, `agent/`'s session construction, and (with
 * real credentials in `.env`) a real Claude session and real Pipedream MCP
 * calls (plan 0003 — Notion access, like every other third-party app, goes
 * through a Pipedream connection now, not a dedicated `NOTION_TOKEN`).
 *
 * Usage: `pnpm mock:whatsapp`
 *
 * **Writes to `MOCK_DATABASE_URL`, never `DATABASE_URL` — required, not
 * optional; see `assertMockDatabaseIsSeparate` below and `scripts/
 * sync-mock-db.ts`'s header for the real incident (2026-08-20/21) that made
 * this mandatory.** Every turn this REPL drives is otherwise completely
 * real — `recordInboundMessage`/`recordOutboundMessage`, memory extraction,
 * `create_automation` all genuinely write rows, and for a while those rows
 * landed in the real production database because `DATABASE_URL` was the
 * only connection this script had. `docker compose --profile mock-db up -d`
 * gives you a free local Postgres for this; `pnpm sync:mock-db` copies real
 * names/roles/groups into it (never chat content) so testing still looks
 * realistic without ever being able to touch what real production reads.
 *
 * `ANTHROPIC_API_KEY` does NOT need to be set in `.env` —
 * `agent/rocky/index.ts`'s `resolveDefaultProvider` checks for a usable
 * `claude` CLI session first (verified empirically, 2026-08-11: a turn
 * succeeds off the CLI's own already-authenticated session, the headless-auth
 * path `vendor/rocky-proxy/claude-cli/src/auth.ts` documents) and only falls
 * back to `ANTHROPIC_API_KEY` if the CLI isn't usable — this script fails
 * fast at startup, not on the first message, if neither is available. Also
 * set `ANYA_DRY_RUN=false` in `.env` — its default
 * (`true`) still runs a real turn but only logs the reply instead of
 * printing it. `WHATSAPP_*` env vars are irrelevant here (this script
 * never touches `zaileys`) but `config/index.ts`'s schema still validates
 * them as part of the one shared config shape — set
 * `WHATSAPP_AUTH_METHOD=qr` in `.env` if you don't already have a real
 * WhatsApp phone number configured, just to
 * satisfy that validation.
 *
 * Does NOT acquire the Postgres leadership advisory lock
 * (`db/index.ts`'s `acquireLeadership`) — that exists to stop two *real*
 * instances double-connecting one WhatsApp session, which has no meaning for
 * a disposable local testing tool. Running this alongside a real `pnpm dev`/
 * production instance is fine *because* they now connect to two different
 * databases (`MOCK_DATABASE_URL` vs `DATABASE_URL`) — before that separation
 * existed, "fine" was the wrong word: see the header note above.
 *
 * Uses real-looking data whenever the mock database has been populated by
 * `pnpm sync:mock-db` (checked via `ORGANIZATION_SLUG`/the one organizations
 * row `getOrganization` finds — in the *mock* database, not the real one):
 * real names, real roles, real `chapter_groups`/`group_participants`
 * membership as of the last sync, and `ANYA_ORGANISER_DM_JID` from `.env` for
 * the organiser-DM test subject (`src/transport/mock/real-cast.ts`) — so
 * testing still looks like the real chapter instead of a separate,
 * increasingly-stale fake cast. Only falls back to the fixed fixture cast
 * (`src/transport/mock/fixtures.ts`, the fabricated "anya-mock" org) when
 * `pnpm sync:mock-db` has never been run — a fresh mock database with
 * nothing in it yet.
 */
import { createInterface } from "node:readline/promises";
import {
  handleIncomingMessage,
  processTurnForBatch,
  type MessageHandlerDeps,
} from "../src/agent/handle-message.js";
import { handleDeletedMessage } from "../src/agent/handle-delete.js";
import { createRockyProxy, resolveDefaultProvider } from "../src/agent/rocky/index.js";
import { checkClassifierReadiness } from "../src/agent/classifier-readiness.js";
import { runSchedulerTick } from "../src/scheduler/tick.js";
import { mintAccessToken } from "../src/tools/pipedream/client.js";
import { refreshAppToolCache } from "../src/tools/pipedream/sync.js";
import { createPipedreamAccountSource } from "../src/tools/pipedream/account-source.js";
import { createBrowserContextRegistry } from "../src/tools/browser/context-registry.js";
import { createMessageVolumeTracker } from "../src/agent/message-volume.js";
import { createChatMessageQueue } from "../src/agent/message-queue.js";
import { createMessageBatcher } from "../src/agent/message-batch.js";
import { buildGroupTriggerSetup } from "../src/agent/triggers.js";
import { createR2AttachmentStore, isR2Configured } from "../src/attachments/r2.js";
import { createOpenAiEmbedder } from "../src/embeddings/index.js";
import { createOpenAiTranscriber } from "../src/voice/index.js";
import { loadConfig } from "../src/config/index.js";
import { assertMockDatabaseIsSeparate } from "./mock-db-safety.js";
import { connect } from "../src/db/index.js";
import { getChapterGroups, getOrganization, syncGroupParticipants } from "../src/identity/index.js";
import { createLogger, systemClock } from "../src/lib/index.js";
import { ANYA_CONTACT_JID } from "../src/transport/repository.js";
import { createMockTransport } from "../src/transport/mock/index.js";
import type { MockContact, MockGroup } from "../src/transport/mock/index.js";
import { loadRealContacts, loadRealGroups } from "../src/transport/mock/real-cast.js";
import type { Jid } from "../src/transport/jid.js";
import { mockContacts, mockGroups, seedMockEnvironment } from "../src/transport/mock/fixtures.js";

const SOURCE_VENDOR = "mock";

/**
 * This mock's own convention for representing @mentions in typed text —
 * NOT a reproduction of WhatsApp's real @mention wire format (unverified,
 * out of scope to reproduce exactly), same disclaimer
 * `ReceiveMessageInput.isMentioned`'s own doc comment already carries.
 * Distinct from the existing `@anya` → `isMentioned` handling: this is for
 * `mentionedJids`, the free pre-filter `agent/triggers.ts`'s
 * `createReplyToAnyaRule` uses to skip its classifier call outright when
 * someone else was explicitly tagged.
 */
function deriveMentionedJids(text: string, people: ReturnType<typeof mockContacts>): Jid[] {
  const jids: Jid[] = [];
  for (const match of text.matchAll(/@(\w+)/g)) {
    const token = match[1];
    if (token === undefined) continue;
    if (token.toLowerCase() === "anya") {
      jids.push(ANYA_CONTACT_JID);
      continue;
    }
    const person = people.find((p) => p.pushName.toLowerCase() === token.toLowerCase());
    if (person) jids.push(person.jid);
  }
  return jids;
}

/** Set once `connect()` has run, so the top-level failure handler can release
 * the connection on a path that never reaches the REPL's own cleanup. */
let releaseDb: (() => Promise<void>) | null = null;

function printCast(
  people: ReturnType<typeof mockContacts>,
  group: ReturnType<typeof mockGroups>[number],
  organiserDmName: string,
): void {
  process.stdout.write("\nMock people:\n");
  people.forEach((p, i) => {
    process.stdout.write(`  ${i + 1}. ${p.pushName.padEnd(10)} ${p.jid}\n`);
  });
  process.stdout.write("\nMock chats:\n");
  process.stdout.write(`  g. ${group.name} (group)\n`);
  process.stdout.write(`  d. DM with ${organiserDmName} (organiser-DM bypass path)\n`);
  process.stdout.write(
    "\nCommands: :as <n>  :chat <g|d>  :people  :chats  :tick  :delete <N>  :reply <N|aN> <text>  :help  :quit\n" +
      "  :tick runs one scheduler pass now (plan 0004 — due/pending automations fire immediately,\n" +
      "  instead of waiting for the real interval).\n" +
      "  :delete <N> simulates the sender of [msg #N] deleting that message for everyone\n" +
      "  (plan 0006 D8) — N is the index printed after each message you sent.\n" +
      "  :reply <N> <text> sends <text> as a WhatsApp reply-quote to the Nth message a\n" +
      "  human has sent in this chat (0-indexed, per-chat, per-direction); :reply a<N> <text>\n" +
      "  replies to the Nth message Anya herself sent in this chat instead — the continuation/\n" +
      "  reply-to-Anya trigger rules (ADR 0013 amendment) key off which one it is.\n" +
      "Anything else is sent as a message from whoever you're acting as.\n" +
      'Include "@anya" in your message to address her (isMentioned) — a\n' +
      "message that doesn't address her is correctly ignored, same as real chat.\n" +
      'Include "@<pushname>" anywhere in a message to record it in mentionedJids — the\n' +
      "signal createReplyToAnyaRule's free pre-filter checks before ever calling its classifier.\n\n",
  );
}

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger({ level: config.logLevel, pretty: false });
  const mockDatabaseUrl = assertMockDatabaseIsSeparate(config);

  // Before `connect()`, same as src/index.ts: this spawns two `claude`
  // subprocesses and needs nothing from the database, so a failure here
  // should not have to unwind an open connection.
  const sessionFactory = createRockyProxy();
  const provider = await resolveDefaultProvider(
    config.model.anthropicApiKey,
    log,
    config.model.claudeConfigDir ?? null,
  );

  const { db, close } = connect(mockDatabaseUrl);
  // One real instance for this whole process, same as `src/index.ts` — see
  // `tools/browser/context-registry.ts`'s own header for why a scope's
  // Chromium context must outlive a single turn now, and this script's own
  // README-equivalent cleanup story (below) for why it still needs an
  // explicit close somewhere.
  const browserContextRegistry = createBrowserContextRegistry({
    clock: systemClock,
    log,
    idleTimeoutMs: config.browser.idleTimeoutMinutes * 60_000,
    maxConcurrentContexts: config.browser.maxConcurrentContexts,
  });
  const closeEverything = async (): Promise<void> => {
    await browserContextRegistry.closeAll();
    await close();
  };
  // src/index.ts wraps its post-connect work in try/catch because a leaked
  // `max: 1` connection there keeps a *production* instance alive holding the
  // leadership lock. This script never takes that lock, so the stakes are
  // only "the REPL hangs instead of exiting" — handled by publishing
  // `closeEverything` to the two paths that can leave without reaching the
  // `:quit` cleanup: an escaping throw, and Ctrl-C (which previously skipped
  // cleanup entirely, since there was no signal handler at all).
  releaseDb = closeEverything;
  process.once("SIGINT", () => {
    process.stdout.write("\nInterrupted.\n");
    void closeEverything().finally(() => process.exit(130));
  });

  // Prefer a real, already-seeded organization over the fabricated
  // "anya-mock" fixture whenever one exists — see real-cast.ts's header on
  // why mixing the two once real data exists is worth avoiding entirely,
  // not just labelling clearly.
  process.stdout.write("Resolving mock environment...\n");
  const existingOrganization = await getOrganization(db, config.organizationSlug);

  let organization: NonNullable<typeof existingOrganization>;
  let people: readonly MockContact[];
  let groups: readonly MockGroup[];

  if (existingOrganization) {
    process.stdout.write(
      `Using real organization "${existingOrganization.slug}" — real contacts and groups, no fixture data.\n`,
    );
    organization = existingOrganization;
    people = await loadRealContacts(db, organization.id);
    groups = await loadRealGroups(db, organization.id);
    if (people.length === 0) {
      throw new Error(
        `organization "${organization.slug}" has no directory_profiles rows yet — nothing to run this REPL against`,
      );
    }
    if (groups.length < 2) {
      throw new Error(
        `this REPL expects at least two chapter_groups rows for "${organization.slug}" (found ${groups.length}) — seed a second group, or fall back to fixture mode by temporarily unsetting ORGANIZATION_SLUG in .env`,
      );
    }
  } else {
    process.stdout.write(
      "No real organization configured — seeding the fixture mock environment instead...\n",
    );
    await seedMockEnvironment(db);
    const seeded = await getOrganization(db, "anya-mock");
    if (!seeded) throw new Error("mock organization seed did not take");
    organization = seeded;
    people = mockContacts();
    groups = mockGroups();
  }

  const group = groups[0];
  const group2 = groups[1];
  if (!group || !group2) throw new Error("expected two groups");
  const transport = createMockTransport({
    contacts: [...people],
    groups: [...groups],
  });
  await transport.start();

  // Fixture mode: Aditya (last in the cast, per fixtures.ts's own design
  // note) — zero role_grants, the organiser-DM-bypass test subject. Real-data
  // mode: whoever the real ANYA_ORGANISER_DM_JID names, falling back to the
  // first real person if that JID isn't in this organization's own roster.
  const organiserDm = existingOrganization
    ? (people.find((p) => p.jid === config.whatsapp.organiserDmJid) ?? people[0])
    : people[people.length - 1];
  if (!organiserDm) throw new Error("expected at least one person");

  // Production runs this on an interval from `src/index.ts`; this script
  // never did, and that turned out to matter. `group_participants` is what
  // every group-scoped read checks membership against (plan 0001, D9), so
  // without a sync the table stays empty, nobody is in any group, and every
  // group-scoped memory is silently invisible in the mock — the environment
  // would have reported "no memory" for a scenario that works in production.
  // Found while walking the scope scenarios end to end, 2026-08-12.
  for (const g of groups) {
    await syncGroupParticipants(transport, db, systemClock, g.jid);
  }

  const configuredGroups = await getChapterGroups(db, organization.id, log);
  const { rules: groupTriggerRules, volumeTracker } = await buildGroupTriggerSetup(config, {
    clock: systemClock,
    log,
    db,
  });

  // Real R2 if configured, same as production (ADR 0012: this environment
  // is "real Claude, real Notion, real DB, mocked WhatsApp only") — though
  // the mock transport's `receiveMessage` only ever injects text messages
  // today, so this has nothing to actually capture yet.
  const r2Config = {
    accountId: config.attachments.r2AccountId,
    accessKeyId: config.attachments.r2AccessKeyId,
    secretAccessKey: config.attachments.r2SecretAccessKey,
    bucketName: config.attachments.r2BucketName,
    endpoint: config.attachments.r2Endpoint,
  };
  const attachmentStore = isR2Configured(r2Config) ? createR2AttachmentStore(r2Config) : null;

  // ADR 0014: the only place an embedding vendor is chosen. `null` when
  // OPENAI_API_KEY is unset, which degrades recall to full-text plus trigram
  // rather than failing — the pre-embedding behaviour.
  const embedder =
    config.model.openaiApiKey.length > 0
      ? createOpenAiEmbedder({ apiKey: config.model.openaiApiKey }, { log })
      : null;

  // Same composition-root construction as `src/index.ts` — see that file's
  // own comment (plan 0005 Phase 8).
  const transcriber =
    config.model.openaiApiKey.length > 0
      ? createOpenAiTranscriber({ apiKey: config.model.openaiApiKey }, { log })
      : null;

  // Same composition-root construction as `src/index.ts` — see that file's
  // own comment (plan 0005 Phase 6, PR1).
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

  const messageQueue = createChatMessageQueue();
  // Same forward-reference pattern src/index.ts uses — see its own comment.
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

  messageHandlerDeps = {
    db,
    clock: systemClock,
    log,
    sessionFactory,
    transport,
    sourceVendor: SOURCE_VENDOR,
    organization,
    configuredGroups,
    configuredOrganiserDmJid: organiserDm.jid,
    // No mock fixture for a creator JID today — the organiser DM already
    // exercises the "unconditional full capability set" path this REPL
    // needs, and the creator-specific rank-immunity path is covered by
    // tools/roles/server.live.test.ts instead.
    configuredCreatorJids: new Set(),
    // The `:tick` REPL command already gives full manual control over the
    // scheduler for testing — the dynamic-wake optimization exists to serve
    // an unattended background interval, which this script deliberately
    // doesn't run (see this file's own header on why leadership isn't taken
    // here either).
    scheduleWaker: null,
    pipedream: pipedreamConfig,
    mintPipedreamToken: mintAccessToken,
    mcpAccountSource,
    defaultCountry: config.phoneDefaultCountry,
    embedder,
    transcriber,
    mainModel: config.model.main,
    provider,
    // Despite the name, this pays through OpenAI, not Anthropic — matches
    // src/index.ts's own wiring (config/index.ts's model.cheap doc comment).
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
    alwaysExtractEnabled: config.alwaysExtract.enabled,
  };
  transport.onMessage((message) => {
    handleIncomingMessage(messageHandlerDeps, message);
  });

  const deleteHandlerDeps = { db, clock: systemClock, log };
  transport.onDelete((event) => {
    void handleDeletedMessage(deleteHandlerDeps, event);
  });

  process.stdout.write(
    `\nNOTE: main model provider resolved to "${provider}" — see the log line just above ` +
      "for why (rocky/index.ts's resolveDefaultProvider: claude CLI if usable, else " +
      "ANTHROPIC_API_KEY directly).\n",
  );
  if (!config.pipedream.clientId) {
    process.stdout.write(
      "NOTE: PIPEDREAM_CLIENT_ID is not set — nobody will have any third-party app tools this session (Notion, Calendar, and everything else now route through Pipedream, plan 0003).\n",
    );
  }
  if (config.safety.dryRun) {
    process.stdout.write(
      "NOTE: ANYA_DRY_RUN is true (its default) — turns run for real, but a reply\n" +
        "is only logged (dryRun: would reply), never actually printed here or sent\n" +
        "anywhere. Set ANYA_DRY_RUN=false in .env to see real replies appear in\n" +
        "this transcript. The same flag also blocks any real Notion write, whether\n" +
        "or not it was confirmed — see docs/decisions/0011-agent-runtime-and-notion-mcp.md §5.5.\n",
    );
  }
  process.stdout.write(
    `NOTE: trigger rules in this session — ${groupTriggerRules.length} rule(s): ` +
      "mention/command (always), " +
      `${config.relevance.nameKeywordEnabled ? "name-keyword (on), " : "name-keyword (off), "}` +
      `relevance classifier (${
        config.relevance.enabled
          ? "on"
          : "off — set ANYA_RELEVANCE_ENABLED=true to try it, needs a real ANTHROPIC_API_KEY"
      }), ` +
      `continuation rules (${
        config.continuation.enabled
          ? "on — same-sender: " +
            (config.continuation.sameSenderEnabled ? "on" : "off") +
            ", reply-to-Anya: " +
            (config.continuation.replyToAnyaEnabled ? "on" : "off")
          : "off — set ANYA_CONTINUATION_ENABLED=true to try it"
      }). ` +
      "See ADR 0013.\n",
  );

  // Same check the real entry point runs — the mock is meant to be a faithful
  // rehearsal, and "why did nothing get remembered" is exactly the question
  // this environment exists to answer before production does.
  await checkClassifierReadiness(
    { apiKey: config.model.openaiApiKey, model: config.model.cheap },
    { log },
  );

  printCast(people, group, organiserDm.pushName);

  let activePerson = people[0];
  if (!activePerson) throw new Error("expected at least one mock person");
  let activeChatId = group.jid;
  let activeChatLabel = group.name;

  const rl = createInterface({ input: process.stdin, output: process.stdout });

  function printPrompt(): string {
    return `[${activePerson?.pushName} → ${activeChatLabel}] > `;
  }

  process.stdout.write(`Acting as ${activePerson.pushName}, sending into ${activeChatLabel}.\n\n`);

  let running = true;
  while (running) {
    const line = (await rl.question(printPrompt())).trim();
    if (line.length === 0) continue;

    if (line.startsWith(":")) {
      const [cmd, ...rest] = line.slice(1).split(/\s+/);
      const arg = rest.join(" ");
      switch (cmd) {
        case "quit":
        case "exit":
          running = false;
          break;
        case "help":
          // Same check the real entry point runs — the mock is meant to be a faithful
          // rehearsal, and "why did nothing get remembered" is exactly the question
          // this environment exists to answer before production does.
          await checkClassifierReadiness(
            { apiKey: config.model.openaiApiKey, model: config.model.cheap },
            { log },
          );

          printCast(people, group, organiserDm.pushName);
          break;
        case "people":
          people.forEach((p, i) =>
            process.stdout.write(`  ${i + 1}. ${p.pushName.padEnd(10)} ${p.jid}\n`),
          );
          break;
        case "chats":
          process.stdout.write(`  g. ${group.name}\n`);
          process.stdout.write(`  g2. ${group2.name}\n`);
          process.stdout.write(`  d. DM with ${organiserDm.pushName}\n`);
          break;
        case "as": {
          const index = Number.parseInt(arg, 10) - 1;
          const chosen = people[index];
          if (!chosen) {
            process.stdout.write(`No such person: "${arg}". Try :people.\n`);
            break;
          }
          activePerson = chosen;
          process.stdout.write(`Now acting as ${activePerson.pushName}.\n`);
          break;
        }
        case "tick": {
          process.stdout.write("Running one scheduler tick...\n");
          await runSchedulerTick({
            db,
            clock: systemClock,
            log,
            sessionFactory,
            mainModel: config.model.main,
            provider,
            whatsapp: transport,
            organizationId: organization.id,
            claudeConfigDir: config.model.claudeConfigDir ?? null,
            chapterTimezone: config.chapterTimezone,
            usageMonthlyCapUsd: config.usage.monthlyCapUsd,
            usageWarnThresholdFraction: config.usage.warnThresholdFraction,
          }).catch((err: unknown) => {
            process.stdout.write(`Scheduler tick failed: ${String(err)}\n`);
          });
          process.stdout.write("Tick done — check automation_runs / list_automations.\n");
          break;
        }
        case "chat": {
          if (arg === "g") {
            activeChatId = group.jid;
            activeChatLabel = group.name;
          } else if (arg === "g2") {
            activeChatId = group2.jid;
            activeChatLabel = group2.name;
          } else if (arg === "d") {
            activeChatId = activePerson.jid;
            activeChatLabel = `DM with ${activePerson.pushName}`;
          } else {
            process.stdout.write(
              `Usage: :chat g   (${group.name})  :chat g2   (${group2.name})  ` +
                "or  :chat d   (DM as whoever you're acting as)\n",
            );
            break;
          }
          process.stdout.write(`Now sending into: ${activeChatLabel}\n`);
          break;
        }
        case "delete": {
          const index = Number.parseInt(arg, 10);
          if (Number.isNaN(index)) {
            process.stdout.write(
              "Usage: :delete <N>   (N is the [msg #N] shown after a message you sent)\n",
            );
            break;
          }
          const deleted = transport.receiveDelete(index);
          process.stdout.write(
            deleted
              ? `Deleted [msg #${index}] for everyone, as its original sender.\n`
              : `No such message: [msg #${index}]. It has to be a number you actually saw printed.\n`,
          );
          break;
        }
        case "reply": {
          const [target, ...textWords] = rest;
          const text = textWords.join(" ");
          if (target === undefined || text.length === 0) {
            process.stdout.write(
              "Usage: :reply <N> <text>    (reply to the Nth human message in this chat, 0-indexed)\n" +
                "       :reply a<N> <text>   (reply to the Nth message Anya sent in this chat, 0-indexed)\n",
            );
            break;
          }
          const isAnyaTarget = target.toLowerCase().startsWith("a");
          const index = Number.parseInt(isAnyaTarget ? target.slice(1) : target, 10);
          if (Number.isNaN(index)) {
            process.stdout.write(`Invalid reply target: "${target}". Try :help.\n`);
            break;
          }
          transport.receiveMessage({
            senderJid: activePerson.jid,
            chatId: activeChatId,
            text,
            isMentioned: text.toLowerCase().includes("@anya"),
            isCommand: text.startsWith(config.whatsapp.commandPrefix),
            mentionedJids: deriveMentionedJids(text, people),
            replyTo: { kind: isAnyaTarget ? "anya" : "human", index },
          });
          break;
        }
        default:
          process.stdout.write(`Unknown command ":${cmd}". Try :help.\n`);
      }
      continue;
    }

    const isMentioned = line.toLowerCase().includes("@anya");
    const isCommand = line.startsWith(config.whatsapp.commandPrefix);
    transport.receiveMessage({
      senderJid: activePerson.jid,
      chatId: activeChatId,
      text: line,
      isMentioned,
      isCommand,
      mentionedJids: deriveMentionedJids(line, people),
    });
  }

  rl.close();
  await transport.stop();
  releaseDb = null;
  await closeEverything();
  process.stdout.write("\nGoodbye.\n");
}

main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
  // Without this the process would print the error and then sit there:
  // postgres.js keeps its socket open, so `exitCode` never takes effect.
  if (releaseDb) await releaseDb().catch(() => {});
});
