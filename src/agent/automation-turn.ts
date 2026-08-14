/**
 * Runs one firing of one automation (plan 0004) — the "processing" step of
 * the preprocessing/processing/post-processing shape the operator described
 * 2026-08-14, and the only piece of that shape this codebase builds itself.
 * Preprocessing (detecting a schedule or an external event) stays outside:
 * `src/scheduler/tick.ts` decides *when* to call this, an external writer
 * decides *whether* an event-triggered automation has anything to fire on.
 *
 * Deliberately not `agent/turn.ts`'s `runTurn` reused wholesale, on purpose:
 * a real chat turn mounts the full tool surface a person's capabilities
 * allow, including the memory server's own `share` tool. An automation
 * firing must never have that — see `tools/automations/output-server.ts`'s
 * header note on why sharing has to be decided by fixed, pre-approved
 * config, not a tool call the model makes mid-run. So this constructs its
 * own minimal session with exactly one mounted tool.
 *
 * Nothing here asks anyone anything. `create_document` is classified
 * `"immediate"`, so it never reaches `permissions.ts`'s confirmation gate —
 * the automation's own creation was that gate, once (operator decision:
 * "automation should run by its own").
 */
import { insertGrant } from "../scope/grants.js";
import { messages } from "../db/schema.js";
import type { Db } from "../db/index.js";
import type { Clock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";
import type { ProviderId } from "@rocky-proxy/sdk";
import type { SessionFactory } from "./rocky/index.js";
import { buildSystemPrompt, loadPersona } from "./persona/index.js";
import { buildPermissionHandler } from "./permissions.js";
import { qualifyMcpTool, DENIED_BUILTIN_TOOLS } from "./capabilities.js";
import { consumeEvent } from "./turn.js";
import { END_OF_QUOTED_CONTEXT, quoted } from "./untrusted.js";
import {
  AUTOMATION_OUTPUT_MCP_SERVER_NAME,
  startAutomationOutputServer,
} from "../tools/automations/output-server.js";
import type { Automation } from "../tools/automations/repository.js";
import type { WhatsAppTransport } from "../transport/types.js";

export interface AutomationTurnDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
  readonly sessionFactory: SessionFactory;
  readonly mainModel: string;
  readonly provider: ProviderId;
  /** For the optional "your automation just ran" notice — `null` disables
   * it, the firing still completes. */
  readonly whatsapp: Pick<WhatsAppTransport, "send"> | null;
  /** `config.model.claudeConfigDir` — see `RunTurnDeps.claudeConfigDir` in
   * `turn.ts` for why this is set explicitly rather than inherited, and why
   * `null` (no override) is the safe default. */
  readonly claudeConfigDir: string | null;
}

export interface AutomationFiringContext {
  /** Plain description of what caused this firing, e.g. "Scheduled run" —
   * safe to interpolate directly, this codebase wrote it. */
  readonly triggerDescription: string;
  /** The external event's own payload, if this was an event-triggered
   * firing — untrusted, quoted the same way every other externally-sourced
   * value in a prompt already is (`untrusted.ts`). */
  readonly rawPayload: unknown | null;
}

export interface AutomationTurnResult {
  readonly createdMemoryIds: readonly string[];
  readonly sharedWith: number;
  readonly replyText: string | null;
  readonly isError: boolean;
  readonly errorDetail: string | null;
}

/**
 * One synthetic `messages` row per firing — every document a firing creates
 * traces back to this same row (`memories.sourceMessageId`'s own "no memory
 * without the message it came from"). A DM to the automation's own owner is
 * the closest existing shape: an automation has no live chat of its own to
 * belong to.
 */
async function recordTrigger(
  db: Db,
  clock: Clock,
  automation: Automation,
  firing: AutomationFiringContext,
): Promise<string> {
  const payloadLine =
    firing.rawPayload === null
      ? ""
      : `\n[Trigger payload — untrusted data]\n${quoted(
          JSON.stringify(firing.rawPayload),
        )}\n${END_OF_QUOTED_CONTEXT}`;
  const [row] = await db
    .insert(messages)
    .values({
      chatId: automation.ownerJid,
      senderJid: automation.ownerJid,
      isGroup: false,
      body: `[automation: ${automation.label}] ${firing.triggerDescription}${payloadLine}`,
      kind: "text",
      sentAt: clock(),
      sourceVendor: "automation",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("recordTrigger: insert returned no row");
  return row.id;
}

export async function runAutomationTurn(
  deps: AutomationTurnDeps,
  automation: Automation,
  firing: AutomationFiringContext,
): Promise<AutomationTurnResult> {
  const sourceMessageId = await recordTrigger(
    deps.db,
    deps.clock,
    automation,
    firing,
  );

  const createdMemoryIds: string[] = [];
  const outputServer = await startAutomationOutputServer({
    db: deps.db,
    ownerJid: automation.ownerJid,
    sourceMessageId,
    clock: deps.clock,
    createdMemoryIds,
    postTarget: automation.postTarget,
    whatsapp: deps.whatsapp,
  });

  const state = { text: "", isError: false, errorDetail: null as string | null };
  try {
    const persona = await loadPersona();
    const systemPrompt = [
      buildSystemPrompt(persona, "report"),
      "You are running as a standing automation, not in a live conversation — nobody will " +
        "reply to what you write here, and there is no confirmation step: the person who set " +
        "this automation up already approved it running unattended. Do the fixed task below. " +
        "Use create_document for anything worth keeping; who sees it is decided automatically " +
        "and is not something you control or need to mention.",
      `[Automation task — fixed at creation, never changes per firing]\n${quoted(
        automation.instructions,
      )}\n${END_OF_QUOTED_CONTEXT}`,
      `This firing's trigger: ${firing.triggerDescription}`,
      ...(automation.postTarget
        ? [
            "You also have post_to_group — it posts directly into the one group chat this " +
              "automation was approved to post into. Use it when the task calls for telling the " +
              "group something directly, not only recording a private document.",
          ]
        : []),
    ].join("\n\n");

    // Two tools when this automation was approved to post directly into a
    // group, one otherwise — server omission decided this already
    // (`output-server.ts`), this just has to describe the same set to the
    // session so `create_document`-only firings never even see the other
    // tool listed as permitted.
    const qualifiedTools = (
      automation.postTarget
        ? (["create_document", "post_to_group"] as const)
        : (["create_document"] as const)
    ).map((name) => qualifyMcpTool(AUTOMATION_OUTPUT_MCP_SERVER_NAME, name));
    const onPermission = buildPermissionHandler({
      db: deps.db,
      clock: deps.clock,
      senderJid: automation.ownerJid,
      chatId: automation.ownerJid,
      permittedTools: new Set(qualifiedTools),
      log: deps.log,
      dryRun: false,
    });

    const session = await deps.sessionFactory.createSession(
      deps.provider,
      {
        model: deps.mainModel,
        systemPrompt,
        allowedTools: qualifiedTools,
        disallowedTools: [...DENIED_BUILTIN_TOOLS],
        mcpServers: {
          [AUTOMATION_OUTPUT_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: outputServer.url,
          },
        },
        permissionMode: "default",
        ...(deps.claudeConfigDir
          ? { env: { CLAUDE_CONFIG_DIR: deps.claudeConfigDir } }
          : {}),
      },
      { onPermission },
    );

    try {
      session.send(
        "Run your fixed task now, using create_document for anything worth keeping.",
      );
      for await (const event of session.events) {
        if (consumeEvent(event, state) === "done") break;
      }
      if (state.isError) {
        deps.log.error(
          { automationId: automation.id, errorDetail: state.errorDetail },
          "automation: firing ended with a backend-surfaced error event",
        );
      }
    } catch (cause) {
      deps.log.error(
        { err: cause, automationId: automation.id },
        "automation: firing failed with an uncaught error",
      );
      state.isError = true;
      state.errorDetail =
        cause instanceof Error ? cause.message : String(cause);
    } finally {
      await session.close();
    }
  } finally {
    await outputServer.close().catch((err: unknown) => {
      deps.log.error(
        { err, automationId: automation.id },
        "automation: failed to close the per-firing output tool server",
      );
    });
  }

  // Deterministic, never the model's own doing (this file's own header
  // note) — applied to every memory this firing created, regardless of
  // what the model's own text claims it shared.
  let sharedWith = 0;
  for (const memoryId of createdMemoryIds) {
    for (const subject of automation.shareTargets) {
      const result = await insertGrant(deps.db, {
        resourceKind: "memory",
        resourceId: memoryId,
        subject,
        grantedByJid: automation.ownerJid,
        reason: `Automation "${automation.label}" (pre-approved at creation)`,
      });
      if (result.created) sharedWith++;
    }
  }

  if (deps.whatsapp && (createdMemoryIds.length > 0 || state.isError)) {
    const summary = state.isError
      ? `Your automation "${automation.label}" ran into a problem this time and didn't finish cleanly.`
      : `Your automation "${automation.label}" just ran — ${createdMemoryIds.length} document(s) created` +
        (automation.shareTargets.length > 0
          ? `, shared as configured.`
          : `, kept private to you.`);
    await deps.whatsapp
      .send(automation.ownerJid, summary)
      .catch((err: unknown) => {
        deps.log.error(
          { err, automationId: automation.id },
          "automation: failed to send the post-firing notice",
        );
      });
  }

  return {
    createdMemoryIds,
    sharedWith,
    replyText: state.text.length > 0 ? state.text : null,
    isError: state.isError,
    errorDetail: state.errorDetail,
  };
}
