import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { TransportError } from '@rocky-proxy/core';
import type { IncomingMessage } from './protocol.js';
import type { CodexMethod, ParamsFor, ResponseFor } from './protocol/methods.js';

export type NotificationHandler = (method: string, params: unknown) => void;
export type ServerRequestHandler = (method: string, params: unknown) => Promise<unknown>;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

const METHOD_NOT_FOUND = -32601;

/**
 * Newline-delimited JSON-RPC 2.0 client over a child process's stdio.
 *
 * Talks to `codex app-server`. Each message is one JSON object per line.
 * Handles three inbound shapes: responses (have `id` + `result`/`error`),
 * server-initiated requests (have `id` + `method`, must be answered), and
 * notifications (have `method`, no `id`).
 */
export class CodexRpcClient {
  private readonly proc: ChildProcess;
  private readonly rl: Interface;
  private readonly pending = new Map<number | string, Pending>();
  private nextId = 1;
  private stderr = '';
  private closed = false;

  private notificationHandler: NotificationHandler = () => {};
  private serverRequestHandler: ServerRequestHandler = async () => {
    throw new TransportError('No server-request handler registered');
  };

  constructor(
    command = 'codex',
    args: string[] = ['app-server'],
    options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
  ) {
    this.proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: options.cwd,
      env: options.env ?? process.env,
    });
    this.rl = createInterface({ input: this.proc.stdout! });
    this.rl.on('line', (line) => this.onLine(line));
    this.proc.stderr!.on('data', (chunk) => {
      this.stderr += String(chunk);
    });
    this.proc.on('exit', (code) => this.onExit(code));
    this.proc.on('error', (error) =>
      this.failAll(new TransportError('codex app-server failed to start', { cause: error }))
    );
  }

  onNotification(handler: NotificationHandler): void {
    this.notificationHandler = handler;
  }

  onServerRequest(handler: ServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new TransportError('client closed'));
    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.write({ jsonrpc: '2.0', id, method, params });
    return promise as Promise<T>;
  }

  /**
   * Typed request: `params` and the resolved value are derived from the
   * generated protocol (see {@link ParamsFor} / {@link ResponseFor}). Prefer
   * this over {@link request} for app-server methods so a Codex version bump
   * surfaces param/response drift at compile time. Methods whose response is not
   * yet mapped resolve to `unknown`.
   */
  call<M extends CodexMethod>(method: M, params: ParamsFor<M>): Promise<ResponseFor<M>> {
    return this.request<ResponseFor<M>>(method, params);
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new TransportError('client closed'));
    this.rl.close();
    this.proc.kill();
  }

  private write(message: unknown): void {
    this.proc.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: IncomingMessage;
    try {
      message = JSON.parse(trimmed) as IncomingMessage;
    } catch {
      // Non-JSON log line from the server; ignore.
      return;
    }
    void this.dispatch(message);
  }

  private async dispatch(message: IncomingMessage): Promise<void> {
    const hasId = 'id' in message && message.id !== undefined;
    const hasMethod =
      'method' in message && typeof (message as { method?: string }).method === 'string';

    if (hasId && !hasMethod) {
      const response = message as {
        id: number | string;
        result?: unknown;
        error?: { message: string };
      };
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      if (response.error) pending.reject(new TransportError(response.error.message));
      else pending.resolve(response.result);
      return;
    }

    if (hasId && hasMethod) {
      const req = message as { id: number | string; method: string; params?: unknown };
      try {
        const result = await this.serverRequestHandler(req.method, req.params);
        this.write({ jsonrpc: '2.0', id: req.id, result });
      } catch (error) {
        this.write({
          jsonrpc: '2.0',
          id: req.id,
          error: {
            code: METHOD_NOT_FOUND,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return;
    }

    if (hasMethod) {
      const note = message as { method: string; params?: unknown };
      this.notificationHandler(note.method, note.params);
    }
  }

  private onExit(code: number | null): void {
    if (this.closed) return;
    this.closed = true;
    const detail = this.stderr.trim();
    this.failAll(
      new TransportError(
        `codex app-server exited (code ${code ?? 'null'})${detail ? `: ${detail}` : ''}`
      )
    );
  }

  private failAll(error: unknown): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
