import { buildContextWindow, type RockyEvent, type Usage } from '@rocky-proxy/core';
// Hand-curated subset types the item-mapping helpers are written against.
import type {
  CommandAction,
  DynamicToolCallOutputContentItem,
  ItemLifecycleNotification,
  ThreadItem,
} from './protocol.js';
// Generated wire types. `ServerNotification` is the discriminated `{ method,
// params }` union used to narrow every notification's `params` below — a single
// honest cast at the JSON-RPC seam replaces the old per-arm `params as HandType`
// casts, so a wrong field access is a compile error, not a silent `undefined`.
import type {
  ServerNotification,
  ThreadTokenUsageUpdatedNotification,
  TurnError,
  TurnPlanStepStatus,
} from './protocol/index.js';

type WebSearchItem = Extract<ThreadItem, { type: 'webSearch' }>;
type DynamicToolCallItem = Extract<ThreadItem, { type: 'dynamicToolCall' }>;
type CommandExecutionItem = Extract<ThreadItem, { type: 'commandExecution' }>;

/**
 * The primary query/target of a web search. Prefer the explicit `query`, then
 * fall back to the structured `action` — at `item/started` `query` is still
 * empty and the text lives only on `action`.
 */
function webSearchQuery(item: WebSearchItem): string {
  if (item.query) return item.query;
  const action = item.action;
  if (!action) return '';
  switch (action.type) {
    case 'search':
      return action.query ?? action.queries?.[0] ?? '';
    case 'openPage':
    case 'findInPage':
      return action.url ?? '';
    default:
      return '';
  }
}

/**
 * The page a web search opened (`openPage`/`findInPage`), if any. Opening a
 * specific URL is a fetch — surfaced as a `web_fetch` tool call so it renders as a
 * favicon source card (like Claude's WebFetch), not a bland query row.
 */
function webPageUrl(item: WebSearchItem): string | null {
  const action = item.action;
  if (action && (action.type === 'openPage' || action.type === 'findInPage') && action.url) {
    return action.url;
  }
  return null;
}

/**
 * Every query Codex issued for a search. OpenAI's hosted web search returns no
 * result documents to the client, so the queries are the only searchable detail
 * we can show — they become the timeline's "what was searched" list.
 */
function webSearchQueries(item: WebSearchItem): string[] {
  const action = item.action;
  if (action?.type === 'search' && action.queries?.length) {
    return action.queries.filter((q): q is string => typeof q === 'string' && q.length > 0);
  }
  const single = webSearchQuery(item);
  return single ? [single] : [];
}

/** One parsed shell action in a structured, provider-agnostic shape. */
interface ParsedShellAction {
  type: 'read' | 'list' | 'search';
  path?: string;
  query?: string;
  name?: string;
}

/**
 * Map Codex's `commandActions` to structured actions the renderer can promote to
 * dedicated Read/List/Grep rows (matching Claude's tools). `unknown` actions are
 * dropped; the `listFiles` variant is renamed to the neutral `list`. This is the
 * structured counterpart to {@link describeCommandAction}'s human strings — both
 * are surfaced so the UI can pick the richer one.
 */
function parseCommandActions(actions: CommandAction[]): ParsedShellAction[] {
  const out: ParsedShellAction[] = [];
  for (const action of actions) {
    switch (action.type) {
      case 'read':
        out.push({ type: 'read', path: action.path, name: action.name });
        break;
      case 'listFiles':
        out.push({ type: 'list', ...(action.path ? { path: action.path } : {}) });
        break;
      case 'search':
        out.push({
          type: 'search',
          ...(action.query ? { query: action.query } : {}),
          ...(action.path ? { path: action.path } : {}),
        });
        break;
      default:
        break;
    }
  }
  return out;
}

/** A friendly, provider-agnostic label for one parsed shell action. */
function describeCommandAction(action: CommandAction): string {
  switch (action.type) {
    case 'read':
      return `Read ${action.name || action.path}`;
    case 'listFiles':
      return action.path ? `List ${action.path}` : 'List files';
    case 'search':
      return [
        'Search',
        action.query ? `"${action.query}"` : '',
        action.path ? `in ${action.path}` : '',
      ]
        .filter(Boolean)
        .join(' ');
    default:
      return '';
  }
}

/**
 * The `tool_call` input for a shell command. Carries the raw command plus the
 * extra detail the app-server exposes — cwd and Codex's best-effort parse of
 * what the command does — so the UI can show the working directory and a
 * human-readable summary instead of only the argv. Fields are added only when
 * present so a bare command stays `{ command }`.
 */
function commandCallInput(item: CommandExecutionItem): Record<string, unknown> {
  const input: Record<string, unknown> = { command: item.command };
  if (item.cwd) input.cwd = item.cwd;
  const commandActions = item.commandActions ?? [];
  const actions = commandActions.map(describeCommandAction).filter(Boolean);
  if (actions.length > 0) input.actions = actions;
  // Structured actions let the renderer present a Codex read/list/search as the
  // matching dedicated tool card, not just a shell card.
  const parsedActions = parseCommandActions(commandActions);
  if (parsedActions.length > 0) input.parsedActions = parsedActions;
  return input;
}

/** Append a `durationMs` field to a tool_result event only when the backend reports one. */
function withDuration<T extends RockyEvent>(event: T, durationMs: number | null | undefined): T {
  return durationMs == null ? event : { ...event, durationMs };
}

/** Flatten a dynamic tool call's output chunks into the text/image payload. */
function dynamicToolOutput(items: DynamicToolCallOutputContentItem[] | null): string {
  if (!items) return '';
  return items.map((item) => (item.type === 'inputText' ? item.text : item.imageUrl)).join('\n');
}

/** Namespaced display name for a dynamic tool call, matching the MCP convention. */
function dynamicToolName(item: DynamicToolCallItem): string {
  return item.namespace ? `${item.namespace}__${item.tool}` : item.tool;
}

function mapUsage(note: ThreadTokenUsageUpdatedNotification): Usage {
  const total = note.tokenUsage.total;
  return {
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    cacheReadTokens: total.cachedInputTokens,
    reasoningTokens: total.reasoningOutputTokens,
    totalTokens: total.totalTokens,
    contextWindow: note.tokenUsage.modelContextWindow ?? undefined,
  };
}

/**
 * `thread/tokenUsage/updated` carries both cumulative (`total`) usage and the
 * most recent request (`last`). Context occupancy is the latter's input side —
 * the whole conversation sent to the model — over the protocol-reported window.
 */
function tokenUsageEvents(note: ThreadTokenUsageUpdatedNotification): RockyEvent[] {
  const events: RockyEvent[] = [{ type: 'usage', usage: mapUsage(note) }];
  const used = note.tokenUsage.last?.inputTokens ?? 0;
  const context = buildContextWindow(used, { reportedWindow: note.tokenUsage.modelContextWindow });
  if (context) events.push({ type: 'context', context });
  return events;
}

/** Events emitted when a thread item first appears (`item/started`). */
function itemStarted(item: ThreadItem): RockyEvent[] {
  switch (item.type) {
    case 'commandExecution':
      return [{ type: 'tool_call', id: item.id, name: 'shell', input: commandCallInput(item) }];
    case 'fileChange':
      return [
        { type: 'tool_call', id: item.id, name: 'apply_patch', input: { changes: item.changes } },
      ];
    case 'mcpToolCall':
      return [
        {
          type: 'tool_call',
          id: item.id,
          name: `mcp__${item.server}__${item.tool}`,
          input: item.arguments,
        },
      ];
    case 'dynamicToolCall':
      return [
        { type: 'tool_call', id: item.id, name: dynamicToolName(item), input: item.arguments },
      ];
    case 'webSearch': {
      const url = webPageUrl(item);
      return [
        url
          ? { type: 'tool_call', id: item.id, name: 'web_fetch', input: { url } }
          : {
              type: 'tool_call',
              id: item.id,
              name: 'web_search',
              input: { query: webSearchQuery(item) },
            },
      ];
    }
    case 'collabAgentToolCall':
      return [
        {
          type: 'subagent',
          phase: 'started',
          agentId: item.id,
          name: item.tool,
          detail: item.prompt ?? undefined,
        },
      ];
    default:
      return [];
  }
}

/** Events emitted when a thread item finishes (`item/completed`). */
function itemCompleted(item: ThreadItem): RockyEvent[] {
  switch (item.type) {
    case 'commandExecution':
      return [
        withDuration(
          {
            type: 'tool_result',
            id: item.id,
            output: item.aggregatedOutput ?? '',
            isError: item.exitCode !== null && item.exitCode !== 0,
          },
          item.durationMs
        ),
      ];
    case 'fileChange':
      return [
        {
          type: 'tool_result',
          id: item.id,
          output: { status: item.status },
          isError: item.status === 'failed',
        },
      ];
    case 'mcpToolCall':
      return [
        withDuration(
          {
            type: 'tool_result',
            id: item.id,
            output: item.result ?? item.error,
            isError: item.error != null,
          },
          item.durationMs
        ),
      ];
    case 'dynamicToolCall':
      return [
        withDuration(
          {
            type: 'tool_result',
            id: item.id,
            output: dynamicToolOutput(item.contentItems),
            isError: item.success === false,
          },
          item.durationMs
        ),
      ];
    case 'webSearch': {
      const url = webPageUrl(item);
      return [
        {
          type: 'tool_result',
          id: item.id,
          output: url ? { url } : { query: webSearchQuery(item), queries: webSearchQueries(item) },
          isError: false,
        },
      ];
    }
    case 'plan':
      return [{ type: 'plan', entries: [{ content: item.text }] }];
    case 'collabAgentToolCall':
      return [{ type: 'subagent', phase: 'completed', agentId: item.id, name: item.tool }];
    // agentMessage and reasoning are streamed via deltas; nothing to add here.
    default:
      return [];
  }
}

/** Map a Codex turn-plan step status onto the unified {@link PlanEntry} status. */
function mapTurnPlanStatus(status: TurnPlanStepStatus): 'pending' | 'in_progress' | 'completed' {
  return status === 'inProgress' ? 'in_progress' : status;
}

/**
 * Disposition of every `ServerNotification` method: `'event'` = explicitly
 * handled in the switch below (mapped to a `RockyEvent`, or intentionally
 * dropped); `'raw'` = carried verbatim as a `raw` event (persisted, currently
 * invisible in the UI) so nothing is lost.
 *
 * `satisfies Record<ServerNotification['method'], …>` is the "always up to date"
 * guard: a Codex version that adds a notification method fails to compile here
 * until it is classified. Methods promoted to first-class events in a later wave
 * flip `'raw'` → `'event'` here and gain a `case` below.
 *
 * `thread/realtime/*` is opted out at `initialize` (see capabilities.ts) so it is
 * never delivered; it is still classified here to keep the record exhaustive.
 */
export const NOTIFICATION_DISPOSITION = {
  // Mapped to RockyEvents (or intentionally empty).
  'item/agentMessage/delta': 'event',
  'item/reasoning/textDelta': 'event',
  'item/reasoning/summaryTextDelta': 'event',
  'item/reasoning/summaryPartAdded': 'event',
  'item/started': 'event',
  'item/completed': 'event',
  'item/fileChange/patchUpdated': 'event',
  'turn/plan/updated': 'event',
  'thread/tokenUsage/updated': 'event',
  'turn/completed': 'event',
  'thread/compacted': 'event',
  'turn/started': 'event',
  error: 'event',
  // Live streaming + warnings promoted to first-class events (Wave 3).
  'item/commandExecution/outputDelta': 'event',
  'turn/diff/updated': 'event',
  warning: 'event',
  guardianWarning: 'event',
  deprecationNotice: 'event',
  configWarning: 'event',
  'model/rerouted': 'event',
  // Carried as `raw` (nothing lost).
  'account/login/completed': 'raw',
  'account/rateLimits/updated': 'raw',
  'account/updated': 'raw',
  'app/list/updated': 'raw',
  'command/exec/outputDelta': 'raw',
  'externalAgentConfig/import/completed': 'raw',
  'externalAgentConfig/import/progress': 'raw',
  'fs/changed': 'raw',
  'fuzzyFileSearch/sessionCompleted': 'raw',
  'fuzzyFileSearch/sessionUpdated': 'raw',
  'hook/completed': 'raw',
  'hook/started': 'raw',
  'item/autoApprovalReview/completed': 'raw',
  'item/autoApprovalReview/started': 'raw',
  'item/commandExecution/terminalInteraction': 'raw',
  'item/fileChange/outputDelta': 'raw',
  'item/mcpToolCall/progress': 'raw',
  'item/plan/delta': 'raw',
  'mcpServer/oauthLogin/completed': 'raw',
  'mcpServer/startupStatus/updated': 'raw',
  'model/safetyBuffering/updated': 'raw',
  'model/verification': 'raw',
  'process/exited': 'raw',
  'process/outputDelta': 'raw',
  'rawResponseItem/completed': 'raw',
  'remoteControl/status/changed': 'raw',
  'serverRequest/resolved': 'raw',
  'skills/changed': 'raw',
  'thread/archived': 'raw',
  'thread/closed': 'raw',
  'thread/deleted': 'raw',
  'thread/goal/cleared': 'raw',
  'thread/goal/updated': 'raw',
  'thread/name/updated': 'raw',
  'thread/realtime/closed': 'raw',
  'thread/realtime/error': 'raw',
  'thread/realtime/itemAdded': 'raw',
  'thread/realtime/outputAudio/delta': 'raw',
  'thread/realtime/sdp': 'raw',
  'thread/realtime/started': 'raw',
  'thread/realtime/transcript/delta': 'raw',
  'thread/realtime/transcript/done': 'raw',
  'thread/settings/updated': 'raw',
  'thread/started': 'raw',
  'thread/status/changed': 'raw',
  'thread/unarchived': 'raw',
  'turn/moderationMetadata': 'raw',
  'windows/worldWritableWarning': 'raw',
  'windowsSandbox/setupCompleted': 'raw',
} satisfies Record<ServerNotification['method'], 'event' | 'raw'>;

/** A `raw` passthrough event carrying the backend notification verbatim. */
function rawNotification(method: string, params: unknown): RockyEvent[] {
  return [{ type: 'raw', provider: 'codex', data: { method, params } }];
}

/**
 * Derive a stable `code` string from a Codex {@link TurnError}. `codexErrorInfo`
 * is either a bare string variant (`"contextWindowExceeded"`) or a single-key
 * object variant (`{ httpConnectionFailed: {...} }`) — take the discriminant
 * either way; `null` when the backend reported no structured code.
 */
function codexErrorCode(error: TurnError): string | undefined {
  const info = error.codexErrorInfo;
  if (info == null) return undefined;
  return typeof info === 'string' ? info : Object.keys(info)[0];
}

/**
 * Normalize one Codex app-server notification into {@link RockyEvent}s.
 *
 * `params` arrives as `unknown` off the JSON-RPC wire. We pair it with `method`
 * into the generated {@link ServerNotification} discriminated union with ONE
 * documented cast, then `switch (notif.method)` narrows `notif.params` to the
 * exact generated wire type in each arm — so a wrong field access is a compile
 * error, not a silent runtime `undefined`. (The `item/*` lifecycle arms read the
 * item off the curated hand `ItemLifecycleNotification` subset the mapping
 * helpers are written against.)
 *
 * Routing is exhaustive over {@link NOTIFICATION_DISPOSITION}: methods classified
 * `'event'` are mapped below; everything else (and any truly unknown method) is
 * carried as a `raw` event so nothing is ever silently dropped.
 *
 * `session_init` and `turn` interrupt tracking are handled by the session
 * (which has the `thread/start` response and the active turn id), not here.
 */
export function normalizeCodexNotification(method: string, params: unknown): RockyEvent[] {
  const notif = { method, params } as ServerNotification;
  switch (notif.method) {
    case 'item/agentMessage/delta':
      return [{ type: 'text_delta', text: notif.params.delta }];

    case 'item/reasoning/textDelta':
      return [{ type: 'thinking_delta', text: notif.params.delta }];

    // Reasoning SUMMARY deltas render as thinking too; a new summary part is a
    // paragraph break in the same stream.
    case 'item/reasoning/summaryTextDelta':
      return [{ type: 'thinking_delta', text: notif.params.delta }];

    case 'item/reasoning/summaryPartAdded':
      return [{ type: 'thinking_delta', text: '\n\n' }];

    // Live turn-plan checklist → a `todo`. `turnId` lets the store keep ONE live
    // todo block per turn even when interleaved with tool activity.
    case 'turn/plan/updated':
      return [
        {
          type: 'todo',
          turnId: notif.params.turnId,
          items: notif.params.plan.map((step) => ({
            content: step.step,
            status: mapTurnPlanStatus(step.status),
          })),
        },
      ];

    // Live apply_patch diff: re-emit the tool_call with the same item id so the
    // store overwrites the existing apply_patch block's input (same shape as the
    // `item/started` fileChange mapping).
    case 'item/fileChange/patchUpdated':
      return [
        {
          type: 'tool_call',
          id: notif.params.itemId,
          name: 'apply_patch',
          input: { changes: notif.params.changes },
        },
      ];

    // Live terminal output for a running command → streamed onto its tool call.
    case 'item/commandExecution/outputDelta':
      return [{ type: 'tool_output_delta', id: notif.params.itemId, delta: notif.params.delta }];

    // Cumulative turn diff → a live "changes" view. `turnId` keys the store's
    // single live diff block per turn (the diff is cumulative, so each supersedes).
    case 'turn/diff/updated':
      return [{ type: 'turn_diff', turnId: notif.params.turnId, diff: notif.params.diff }];

    // Non-blocking warnings (distinct from errors so they render, not drop).
    case 'warning':
      return [{ type: 'warning', message: notif.params.message, kind: 'general' }];

    case 'guardianWarning':
      return [{ type: 'warning', message: notif.params.message, kind: 'guardian' }];

    case 'deprecationNotice': {
      const { summary, details } = notif.params;
      return [
        {
          type: 'warning',
          message: details ? `${summary}\n\n${details}` : summary,
          kind: 'deprecation',
        },
      ];
    }

    case 'configWarning': {
      const { summary, details, path } = notif.params;
      const message = [summary, details, path ? `(${path})` : ''].filter(Boolean).join('\n');
      return [{ type: 'warning', message, kind: 'config' }];
    }

    case 'model/rerouted':
      return [
        {
          type: 'warning',
          message: `Model switched from ${notif.params.fromModel} to ${notif.params.toModel}.`,
          kind: 'general',
        },
      ];

    case 'item/started':
      return itemStarted((params as ItemLifecycleNotification).item);

    case 'item/completed':
      return itemCompleted((params as ItemLifecycleNotification).item);

    case 'thread/tokenUsage/updated':
      return tokenUsageEvents(notif.params);

    case 'turn/completed': {
      // `turn.status` is a closed enum. Map explicitly so a non-'completed'
      // terminal status (interrupted/failed) is not coerced to a "Done" result.
      const status = notif.params.turn.status;
      const subtype =
        status === 'completed' ? 'success' : status === 'failed' ? 'error' : 'interrupted';
      return [
        {
          type: 'result',
          subtype,
          durationMs: notif.params.turn.durationMs ?? undefined,
          isError: subtype === 'error',
        },
      ];
    }

    case 'thread/compacted':
      return [{ type: 'compact_boundary' }];

    case 'error': {
      // Generated `ErrorNotification`: { error: TurnError, willRetry, threadId,
      // turnId }. The human message lives at `error.message` (there is NO
      // top-level `message` — the old hand type had it wrong). `willRetry` marks
      // a transient, auto-retried error the consumer should render softly rather
      // than treat as terminal. Not session-fatal — no `fatal` flag.
      const { error, willRetry } = notif.params;
      const code = codexErrorCode(error);
      return [
        {
          type: 'error',
          message: error.message || 'Unknown Codex error',
          retryable: willRetry,
          ...(code ? { code } : {}),
        },
      ];
    }

    case 'turn/started':
      return [];

    default:
      // Everything classified `'raw'` in NOTIFICATION_DISPOSITION, plus any
      // truly unknown method — carried verbatim, never dropped.
      return rawNotification(method, params);
  }
}
