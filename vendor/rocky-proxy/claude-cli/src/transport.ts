import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { TransportError, withClaudeProfile } from '@rocky-proxy/core';
import type {
  CanUseToolRequest,
  IncomingMessage,
  InboundControlRequest,
  StreamMessage,
} from './protocol.js';

/** Handles a conversation (non-control) message. */
export type StreamHandler = (message: StreamMessage) => void;

/** Answers a permission control request from the CLI; the resolved value is the
 *  `can_use_tool` result payload sent back verbatim. */
export type CanUseToolHandler = (
  request: CanUseToolRequest,
  signal: AbortSignal,
) => Promise<unknown>;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

const CONTROL_REQUEST_TYPES = new Set(['control_request', 'control_response', 'control_cancel_request']);

/**
 * Drives the local `claude` binary in headless stream-json mode over stdio.
 *
 * One long-lived process per session. The same newline-delimited JSON pipe
 * carries two interleaved channels:
 * - conversation messages → {@link StreamHandler}
 * - the control protocol: requests we send (`request`, awaiting a response),
 *   and `can_use_tool` requests the CLI sends us (answered via
 *   {@link CanUseToolHandler}, with `control_cancel_request` aborting them).
 *
 * This is exactly what the Agent SDK does internally; we speak it directly so
 * the package has no SDK dependency and reaches every CLI flag.
 */
export class ClaudeCliTransport {
  private readonly proc: ChildProcess;
  private readonly rl: Interface;
  private readonly pending = new Map<string, Pending>();
  private readonly inflightInbound = new Map<string, AbortController>();
  private stderr = '';
  private closed = false;
  private idCounter = 0;

  private streamHandler: StreamHandler = () => {};
  private closeHandler: (error?: TransportError) => void = () => {};
  private canUseTool: CanUseToolHandler = async () => ({
    behavior: 'deny',
    message: 'No permission handler configured.',
  });

  constructor(
    args: string[],
    options: { command?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.proc = spawn(options.command ?? 'claude', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: options.cwd,
      env: withClaudeProfile(options.env),
    });
    this.rl = createInterface({ input: this.proc.stdout! });
    this.rl.on('line', (line) => this.onLine(line));
    this.proc.stderr!.on('data', (chunk) => {
      this.stderr += String(chunk);
    });
    this.proc.on('exit', (code) => this.onExit(code));
    this.proc.on('error', (error) =>
      this.failAll(new TransportError('claude CLI failed to start', { cause: error })),
    );
  }

  onStream(handler: StreamHandler): void {
    this.streamHandler = handler;
  }

  onCanUseTool(handler: CanUseToolHandler): void {
    this.canUseTool = handler;
  }

  /** Invoked once when the CLI process exits unexpectedly. */
  onClose(handler: (error?: TransportError) => void): void {
    this.closeHandler = handler;
  }

  /**
   * Queue a user turn on stdin. `content` may be a plain string or a
   * content-block array (e.g. `[{type:'text',text:'…'},{type:'image',…}]`)
   * for adapters that send image attachments. The stream-json wire format
   * accepts the same `MessageParam.content` union as the Agent SDK.
   */
  sendUser(content: string | unknown[], sessionId?: string): void {
    if (this.closed) return;
    this.write({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      ...(sessionId ? { session_id: sessionId } : {}),
    });
  }

  /** Send a control request and await the CLI's success response. */
  control<T = unknown>(subtype: string, extra: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new TransportError('transport closed'));
    const requestId = `req_${++this.idCounter}_${Date.now().toString(36)}`;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
    });
    this.write({ type: 'control_request', request_id: requestId, request: { subtype, ...extra } });
    return promise as Promise<T>;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.inflightInbound.values()) controller.abort();
    this.inflightInbound.clear();
    this.failAll(new TransportError('transport closed'));
    this.rl.close();
    this.proc.stdin?.end();
    this.proc.kill();
  }

  private write(message: unknown): void {
    this.proc.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') return;
    let message: IncomingMessage;
    try {
      message = JSON.parse(trimmed) as IncomingMessage;
    } catch {
      // Non-JSON log line; ignore.
      return;
    }
    this.dispatch(message);
  }

  private dispatch(message: IncomingMessage): void {
    switch (message.type) {
      case 'control_response': {
        const { request_id: id } = message.response;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        if (message.response.subtype === 'error') {
          pending.reject(new TransportError(message.response.error ?? 'control request failed'));
        } else {
          pending.resolve(message.response.response);
        }
        return;
      }
      case 'control_request':
        void this.handleInboundControl(message);
        return;
      case 'control_cancel_request':
        this.inflightInbound.get(message.request_id)?.abort();
        this.inflightInbound.delete(message.request_id);
        return;
      case 'keep_alive':
      case 'transcript_mirror':
        return;
      default:
        if (!CONTROL_REQUEST_TYPES.has(message.type)) {
          this.streamHandler(message as StreamMessage);
        }
    }
  }

  private async handleInboundControl(message: InboundControlRequest): Promise<void> {
    const { request_id: requestId, request } = message;
    if (request.subtype !== 'can_use_tool') {
      // Unknown inbound control request (e.g. hook_callback we don't drive).
      this.write({
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error: `Unsupported control subtype '${request.subtype}'` },
      });
      return;
    }
    const controller = new AbortController();
    this.inflightInbound.set(requestId, controller);
    try {
      const result = await this.canUseTool(request as CanUseToolRequest, controller.signal);
      if (this.closed) return;
      this.write({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response: result },
      });
    } catch (error) {
      if (this.closed) return;
      this.write({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      this.inflightInbound.delete(requestId);
    }
  }

  private onExit(code: number | null): void {
    if (this.closed) return;
    this.closed = true;
    const detail = this.stderr.trim();
    const error = new TransportError(
      `claude CLI exited (code ${code ?? 'null'})${detail ? `: ${detail}` : ''}`,
    );
    this.failAll(error);
    this.closeHandler(code === 0 ? undefined : error);
  }

  private failAll(error: unknown): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
