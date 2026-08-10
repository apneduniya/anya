import {
  type AccountInfo,
  type AgentSession,
  AsyncQueue,
  denyAll,
  type McpServerConfig,
  type McpServerStatus,
  type McpSetServersResult,
  type MessageInput,
  formatDocumentText,
  type ModelDescriptor,
  type PermissionHandler,
  type PermissionMode,
  type ReasoningEffort,
  type RockyEvent,
  type SendInput,
  type SessionOptions,
  toMessageInput,
  type Usage,
} from '@rocky-proxy/core';
import { ClaudeStreamDecoder } from './normalize.js';
import { buildClaudeArgs, mapMcpServer } from './options.js';
import { buildCanUseTool } from './permissions.js';
import { ClaudeCliTransport } from './transport.js';

/**
 * Build the stream-json `message.content` from a {@link MessageInput}.
 * Text-only → plain string; messages with images or documents → content-block
 * array. The stream-json wire format accepts the same `MessageParam.content`
 * union as the Agent SDK (verify-needed for older CLI versions; plain string is
 * the safe fallback because all CLIs accept it). Documents ride inline so the
 * content needs no tool call and is independent of the permission mode. Unlike
 * the Agent-SDK adapter, this CLI transport's support for a native `document`
 * block is unverified across CLI versions, so we PREFER the extracted text (a
 * plain text block, the same array shape images already use) and only fall back
 * to a `document` block when there is no text (e.g. a scanned PDF).
 */
export function buildCliContent(
  msg: MessageInput
): string | Array<{ type: string; [key: string]: unknown }> {
  const rich = msg.attachments ?? [];
  if (!rich.length) return msg.text;
  const blocks: Array<{ type: string; [key: string]: unknown }> = [];
  if (msg.text) blocks.push({ type: 'text', text: msg.text });
  for (const att of rich) {
    if (att.kind === 'document') {
      if (att.text != null) {
        blocks.push({ type: 'text', text: formatDocumentText(att) });
      } else if (att.base64 && att.mediaType) {
        blocks.push({
          type: 'document',
          source: { type: 'base64', media_type: att.mediaType, data: att.base64 },
          title: att.name,
        });
      }
      continue;
    }
    if (att.kind !== 'image') continue;
    blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: att.mediaType, data: att.data },
    });
  }
  return blocks;
}

/**
 * A live Claude Code session backed by the local `claude` binary in headless
 * stream-json mode — no Agent SDK. Turns are written to the CLI's stdin;
 * permissions, interrupt, and model/mode switching ride the control protocol.
 */
export class ClaudeCliSession implements AgentSession {
  readonly provider = 'claude-cli';

  private sessionId: string | undefined;
  private latestUsage: Usage | undefined;
  private latestAccount: AccountInfo | undefined;
  /** Models reported by the CLI's `initialize` handshake; empty if unsupported. */
  private supportedModelsList: ModelDescriptor[] = [];
  private readonly output = new AsyncQueue<RockyEvent>();
  /** Stateful per-session decoder: correlates streamed tool-input chunks to ids. */
  private readonly decoder = new ClaudeStreamDecoder();
  private readonly transport: ClaudeCliTransport;
  private readonly ready: Promise<void>;
  private outputClosed = false;

  constructor(options: SessionOptions, handler: PermissionHandler = denyAll) {
    this.transport = new ClaudeCliTransport(buildClaudeArgs(options), {
      cwd: options.cwd,
      env: options.env,
    });
    this.transport.onStream((message) => this.onStream(message));
    this.transport.onCanUseTool(buildCanUseTool(handler));
    this.transport.onClose((error) => this.onClose(error));
    this.ready = this.initialize();
  }

  get id(): string | undefined {
    return this.sessionId;
  }

  get events(): AsyncIterable<RockyEvent> {
    return this.output;
  }

  /**
   * Enable the control protocol before the first turn (matches the SDK's
   * handshake). Best-effort: a stream-json CLI without `initialize` support
   * still works, so we don't fail the session if it errors.
   */
  private async initialize(): Promise<void> {
    try {
      const response = await this.transport.control<{ models?: unknown }>('initialize', {
        hooks: {},
      });
      this.supportedModelsList = parseCliModels(response?.models);
    } catch {
      // Older/newer CLI without an initialize handshake — proceed regardless.
    }
  }

  private onStream(message: Parameters<Parameters<ClaudeCliTransport['onStream']>[0]>[0]): void {
    for (const event of this.decoder.normalize(message)) {
      if (event.type === 'session_init') {
        this.sessionId = event.sessionId;
        this.latestAccount = event.account;
      }
      if (event.type === 'usage') this.latestUsage = event.usage;
      this.output.push(event);
    }
  }

  private onClose(error?: Error): void {
    if (this.outputClosed) return;
    if (error) {
      this.output.push({ type: 'error', message: error.message, fatal: true });
    }
    this.outputClosed = true;
    this.output.close();
  }

  send(input: SendInput): void {
    const msg = toMessageInput(input);
    const content = buildCliContent(msg);
    void this.ready.then(() => this.transport.sendUser(content, this.sessionId));
  }

  async steer(input: SendInput): Promise<void> {
    await this.interrupt();
    this.send(input);
  }

  async interrupt(): Promise<void> {
    try {
      await this.transport.control('interrupt');
    } catch {
      // No active turn to interrupt.
    }
  }

  async setModel(model?: string): Promise<void> {
    await this.transport.control('set_model', { model });
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.transport.control('set_permission_mode', { mode });
  }

  async setEffort(_effort?: ReasoningEffort): Promise<void> {
    // Effort is a spawn-time flag for claude-cli; runtime switching is not supported.
  }

  async setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult> {
    const mapped = Object.fromEntries(
      Object.entries(servers).map(([name, cfg]) => [name, mapMcpServer(cfg)])
    );
    // The control protocol's mcp_set_servers returns { added, removed, errors }.
    // Fall back gracefully if the response shape differs (e.g. older CLI versions).
    let result: McpSetServersResult = { added: [], removed: [], errors: {} };
    try {
      const raw = await this.transport.control<McpSetServersResult>('mcp_set_servers', {
        servers: mapped,
      });
      if (raw && typeof raw === 'object') {
        result = {
          added: Array.isArray(raw.added) ? raw.added : [],
          removed: Array.isArray(raw.removed) ? raw.removed : [],
          errors: raw.errors && typeof raw.errors === 'object' ? raw.errors : {},
        };
      }
    } catch {
      // Unsupported control subtype — treat as success with empty diff.
    }
    // Always re-query status and emit so the UI stays consistent.
    const statuses = await this.mcpStatus();
    if (!this.outputClosed) this.output.push({ type: 'mcp_status', servers: statuses });
    return result;
  }

  async mcpStatus(): Promise<McpServerStatus[]> {
    try {
      // mcp_status may return a bare array or { servers: [...] } depending on CLI version.
      const raw = await this.transport.control<unknown>('mcp_status');
      const list = Array.isArray(raw) ? raw : ((raw as { servers?: unknown[] }).servers ?? []);
      return (
        list as Array<{
          name: string;
          status: string;
          error?: string;
          toolCount?: number;
          scope?: string;
        }>
      ).map((s) => ({
        name: s.name,
        status: s.status,
        error: s.error,
        toolCount: s.toolCount,
        scope: s.scope,
      }));
    } catch {
      return [];
    }
  }

  async usage(): Promise<Usage | undefined> {
    return this.latestUsage;
  }

  async account(): Promise<AccountInfo | undefined> {
    return this.latestAccount;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    // Models arrive in the initialize handshake; wait for it to settle first.
    await this.ready;
    return this.supportedModelsList;
  }

  async close(): Promise<void> {
    this.transport.close();
    this.onClose();
  }
}

/**
 * Normalize the `models` array from the CLI's `initialize` response (each entry
 * is a `{ value, displayName, description, supportsEffort? }` ModelInfo) into the
 * provider-agnostic {@link ModelDescriptor}. Tolerates a missing/odd shape.
 */
function parseCliModels(raw: unknown): ModelDescriptor[] {
  if (!Array.isArray(raw)) return [];
  const models: ModelDescriptor[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const model = entry as {
      value?: unknown;
      displayName?: unknown;
      description?: unknown;
      supportsEffort?: unknown;
    };
    if (typeof model.value !== 'string' || !model.value) continue;
    models.push({
      id: model.value,
      displayName: typeof model.displayName === 'string' ? model.displayName : model.value,
      description: typeof model.description === 'string' ? model.description : undefined,
      supportsEffort: typeof model.supportsEffort === 'boolean' ? model.supportsEffort : undefined,
    });
  }
  return models;
}
