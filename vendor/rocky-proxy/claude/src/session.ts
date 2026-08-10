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
import {
  type AccountInfo as ClaudeAccountInfo,
  query,
  type Query,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { mapClaudeOptions, mapMcpServer } from './options.js';
import { normalizeClaudeMessage } from './normalize.js';
import { buildCanUseTool } from './permissions.js';

/**
 * Build the Claude `MessageParam.content` from a {@link MessageInput}.
 * Text-only messages use a plain string (backwards-compatible); messages with
 * image or document attachments produce a content-block array. Documents ride
 * inline — a native `document` block for PDFs (base64), a labeled text block for
 * everything else — so the content reaches the model without any tool call and
 * therefore independent of the session's permission mode.
 */
type UserContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | {
      type: 'document';
      source: { type: 'base64'; media_type: string; data: string };
      title?: string;
    };

export function buildClaudeContent(msg: MessageInput): string | UserContentBlock[] {
  const rich = msg.attachments ?? [];
  if (!rich.length) return msg.text;
  const blocks: UserContentBlock[] = [];
  if (msg.text) blocks.push({ type: 'text', text: msg.text });
  for (const att of rich) {
    if (att.kind === 'image') {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: att.mediaType, data: att.data },
      });
    } else if (att.kind === 'document') {
      if (att.base64 && att.mediaType) {
        blocks.push({
          type: 'document',
          source: { type: 'base64', media_type: att.mediaType, data: att.base64 },
          title: att.name,
        });
      } else {
        blocks.push({ type: 'text', text: formatDocumentText(att) });
      }
    }
  }
  return blocks;
}

function mapAccount(info: ClaudeAccountInfo): AccountInfo {
  return {
    email: info.email,
    organization: info.organization,
    subscriptionType: info.subscriptionType,
    apiKeySource: info.apiKeySource ?? info.tokenSource,
    backend: info.apiProvider,
  };
}

/** A live Claude Code session backed by the Agent SDK in streaming-input mode. */
export class ClaudeSession implements AgentSession {
  readonly provider = 'claude';

  private sessionId: string | undefined;
  private latestUsage: Usage | undefined;
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly output = new AsyncQueue<RockyEvent>();
  private readonly abort = new AbortController();
  private readonly query: Query;
  private readonly pumpDone: Promise<void>;

  constructor(options: SessionOptions, handler: PermissionHandler = denyAll) {
    this.query = query({
      prompt: this.inputIterable(),
      options: {
        ...mapClaudeOptions(options),
        canUseTool: buildCanUseTool(handler),
        abortController: this.abort,
      },
    });
    this.pumpDone = this.pump();
  }

  get id(): string | undefined {
    return this.sessionId;
  }

  get events(): AsyncIterable<RockyEvent> {
    return this.output;
  }

  private async *inputIterable(): AsyncGenerator<SDKUserMessage> {
    for await (const message of this.input) yield message;
  }

  private async pump(): Promise<void> {
    try {
      for await (const message of this.query) {
        for (const event of normalizeClaudeMessage(message)) {
          if (event.type === 'session_init') this.sessionId = event.sessionId;
          if (event.type === 'usage') this.latestUsage = event.usage;
          this.output.push(event);
        }
      }
    } catch (error) {
      if (!this.abort.signal.aborted) {
        this.output.push({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          fatal: true,
        });
      }
    } finally {
      this.output.close();
    }
  }

  send(input: SendInput): void {
    const msg = toMessageInput(input);
    const content = buildClaudeContent(msg);
    this.input.push({
      type: 'user',
      message: { role: 'user', content: content as SDKUserMessage['message']['content'] },
      parent_tool_use_id: null,
      ...(this.sessionId ? { session_id: this.sessionId } : {}),
    });
  }

  async steer(input: SendInput): Promise<void> {
    await this.interrupt();
    this.send(input);
  }

  async interrupt(): Promise<void> {
    try {
      await this.query.interrupt();
    } catch {
      // No active turn to interrupt.
    }
  }

  async setModel(model?: string): Promise<void> {
    await this.query.setModel(model);
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.query.setPermissionMode(mode);
  }

  async setEffort(_effort?: ReasoningEffort): Promise<void> {
    // Effort is a session-start option for the Claude Agent SDK; runtime switching is not supported.
  }

  async setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult> {
    const mapped = Object.fromEntries(
      Object.entries(servers).map(([name, cfg]) => [name, mapMcpServer(cfg)]),
    );
    // The SDK returns { added, removed, errors } directly.
    const result = await (this.query as unknown as {
      setMcpServers(s: typeof mapped): Promise<McpSetServersResult>;
    }).setMcpServers(mapped);
    // Emit a live status update so SSE subscribers see the new state.
    const statuses = await this.mcpStatus();
    this.output.push({ type: 'mcp_status', servers: statuses });
    return result;
  }

  async mcpStatus(): Promise<McpServerStatus[]> {
    const raw = await (this.query as unknown as {
      mcpServerStatus(): Promise<Array<{ name: string; status: string; error?: string; tools?: unknown[]; scope?: string }>>;
    }).mcpServerStatus();
    return raw.map((s) => ({
      name: s.name,
      status: s.status,
      error: s.error,
      toolCount: Array.isArray(s.tools) ? s.tools.length : undefined,
      scope: s.scope,
    }));
  }

  async usage(): Promise<Usage | undefined> {
    return this.latestUsage;
  }

  async account(): Promise<AccountInfo | undefined> {
    try {
      return mapAccount(await this.query.accountInfo());
    } catch {
      return undefined;
    }
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const models = await this.query.supportedModels();
    return models.map((model) => ({
      id: model.value,
      displayName: model.displayName || model.value,
      description: model.description || undefined,
      supportsEffort: model.supportsEffort,
    }));
  }

  async close(): Promise<void> {
    this.input.close();
    this.abort.abort();
    await this.pumpDone;
  }
}
