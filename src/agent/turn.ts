/**
 * The orchestration function `src/index.ts` calls per triggered message.
 * Ties together everything else in `agent/`: ADR 0011 §1's one-fresh-session-
 * per-turn model, §3's capability→tool mapping, and §5's confirmation gate.
 *
 * `db`, `clock`, `log`, and `sessionFactory` are all parameters
 * (agents/conventions/typescript.md) — nothing here imports a live vendor
 * connection, so `fake/index.ts` fully substitutes for a real `claude` CLI
 * process in tests.
 */
import type { RockyEvent } from "@rocky-proxy/sdk";
import { resolveSessionTools } from "./capabilities.js";
import { checkPendingConfirmation } from "./confirmation.js";
import { assembleContext, buildTurnPrompt } from "./context.js";
import { buildPermissionHandler } from "./permissions.js";
import { buildSystemPrompt, loadPersona } from "./persona/index.js";
import { DEFAULT_PROVIDER, type SessionFactory } from "./rocky/index.js";
import type { AgentTurnInput, AgentTurnResult } from "./types.js";
import type { Db } from "../db/index.js";
import type { Logger } from "../lib/logger.js";
import type { Clock } from "../lib/time.js";
import type { NotionMcpConfig } from "../tools/notion/index.js";

export interface RunTurnDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
  readonly sessionFactory: SessionFactory;
  /** `null` before `pnpm seed:org` has run — see `context.ts`'s doc comment
   * on why the organiser-DM bypass must still work in that state. */
  readonly organizationId: string | null;
  readonly notion: NotionMcpConfig;
  readonly mainModel: string;
  readonly confirmationClassifier: {
    readonly apiKey: string;
    readonly model: string;
  };
  readonly dryRun: boolean;
}

/**
 * Consumes the event stream into a single reply. `RockyEvent.type` cases not
 * handled here (tool_call, thinking_delta, usage, ...) are deliberately
 * ignored for the reply text — they're loggable detail, not part of what
 * gets sent back to WhatsApp.
 */
function consumeEvent(
  event: RockyEvent,
  state: { text: string; isError: boolean },
): "continue" | "done" {
  switch (event.type) {
    case "text_delta":
      state.text += event.text;
      return "continue";
    case "result":
      if (event.isError) state.isError = true;
      return "done";
    case "error":
      state.isError = true;
      return event.fatal ? "done" : "continue";
    default:
      return "continue";
  }
}

export async function runTurn(
  deps: RunTurnDeps,
  input: AgentTurnInput,
): Promise<AgentTurnResult> {
  // Classify against any pending write-confirmation BEFORE constructing a
  // session — a PermissionRequest has no access to this chat message's
  // text, only confirmation.ts's pre-session check does (ADR 0011 §5).
  await checkPendingConfirmation(
    deps.db,
    deps.clock,
    deps.confirmationClassifier,
    { log: deps.log },
    input.senderJid,
    input.text,
  );

  const { mcpServers, allowedTools } = resolveSessionTools(
    input.capabilities,
    deps.notion,
  );
  const persona = await loadPersona();
  const systemPrompt = buildSystemPrompt(persona, "chat");
  const context = await assembleContext(
    deps.db,
    deps.organizationId,
    input.senderJid,
  );
  const prompt = buildTurnPrompt(context, input.text);

  const onPermission = buildPermissionHandler({
    db: deps.db,
    clock: deps.clock,
    senderJid: input.senderJid,
    allowedTools: new Set(allowedTools),
    dryRun: deps.dryRun,
  });

  const session = await deps.sessionFactory.createSession(
    DEFAULT_PROVIDER,
    {
      model: deps.mainModel,
      systemPrompt,
      allowedTools: [...allowedTools],
      mcpServers,
      permissionMode: "default",
    },
    { onPermission },
  );

  const state = { text: "", isError: false };
  try {
    session.send(prompt);
    for await (const event of session.events) {
      if (consumeEvent(event, state) === "done") break;
    }
  } catch (cause) {
    deps.log.error(
      { err: cause, senderJid: input.senderJid },
      "agent: turn failed with an uncaught error",
    );
    state.isError = true;
  } finally {
    await session.close();
  }

  return {
    replyText: state.text.length > 0 ? state.text : null,
    isError: state.isError,
  };
}
