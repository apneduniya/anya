import {
  type AccountInfo,
  type AgentSession,
  AsyncQueue,
  denyAll,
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
import { handleCodexServerRequest } from './approvals.js';
import { buildCodexInput } from './attachments.js';
import { buildInitializeCapabilities } from './capabilities.js';
import { CodexRpcClient } from './jsonrpc.js';
import { normalizeCodexNotification } from './normalize.js';
import { buildThreadStartParams, developerInstructionsFrom, mapPermissionMode } from './options.js';
import type {
  AskForApproval,
  GetAccountResponse,
  ModelListResponse,
  SandboxMode,
  ThreadStartResponse,
  TurnStartParams,
} from './protocol.js';

const CLIENT_INFO = { name: 'rocky-proxy', title: null, version: '0.1.0' } as const;

/**
 * True when a `thread/resume` failed because the thread has no rollout on disk — the app-server
 * reports "no rollout found for thread id …". Such threads (created but never given a turn, or whose
 * rollout was cleaned up) are un-resumable; the caller falls back to a fresh thread.
 */
export function isNoRolloutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no rollout found/i.test(message);
}

/** A live Codex session backed by `codex app-server` over JSON-RPC. */
export class CodexSession implements AgentSession {
  readonly provider = 'codex';

  private threadId: string | undefined;
  private currentTurnId: string | undefined;
  private latestUsage: Usage | undefined;
  private modelOverride: string | undefined;
  private effortOverride: ReasoningEffort | undefined;
  private approvalOverride: { approvalPolicy: AskForApproval; sandbox: SandboxMode } | undefined;

  private readonly output = new AsyncQueue<RockyEvent>();

  private constructor(
    private readonly client: CodexRpcClient,
    private readonly handler: PermissionHandler
  ) {}

  /** Spawn the app-server, initialize, and start (or resume) a thread. */
  static async start(
    options: SessionOptions,
    handler: PermissionHandler = denyAll
  ): Promise<CodexSession> {
    const client = new CodexRpcClient('codex', ['app-server'], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    const session = new CodexSession(client, handler);
    await session.init(options);
    return session;
  }

  private async init(options: SessionOptions): Promise<void> {
    // Seed per-turn overrides from the initial session options so the very first
    // turn already honours them (setEffort/setModel apply from the second turn
    // onward if called on the live session).
    this.effortOverride = options.effort;
    this.modelOverride = options.model;

    this.client.onNotification((method, params) => this.onNotification(method, params));
    this.client.onServerRequest((method, params) =>
      handleCodexServerRequest(method, params, this.handler)
    );

    await this.client.request('initialize', {
      clientInfo: CLIENT_INFO,
      capabilities: buildInitializeCapabilities(),
    });
    this.client.notify('initialized');

    // Resolve the thread to run. `forkFrom` wins: fork the (persisted) source
    // thread — copying its full history into a new thread — then resume that new
    // thread so this session continues from the real fork point. Verified against
    // codex-cli 0.142.5: a fresh app-server can fork a persisted thread it never
    // loaded, and resuming the fork carries the source history. `resume` continues
    // an existing thread in place; otherwise start fresh.
    const resumeThreadId = options.forkFrom
      ? (await this.client.call('thread/fork', { threadId: options.forkFrom })).thread.id
      : options.resume;
    // Re-apply workspace instructions on resume/fork too (not just fresh start), so edited rules take
    // effect whole-conversation when a chat is reopened — matching the live-read on the app side.
    const developerInstructions = developerInstructionsFrom(options.systemPrompt);
    const freshStart = () =>
      this.client.request<ThreadStartResponse>('thread/start', buildThreadStartParams(options));
    let start: ThreadStartResponse;
    if (resumeThreadId) {
      try {
        start = await this.client.request<ThreadStartResponse>('thread/resume', {
          threadId: resumeThreadId,
          ...(developerInstructions ? { developerInstructions } : {}),
        });
      } catch (error) {
        // A thread that never ran a turn (e.g. a chat interrupted during startup before its first
        // turn, or one whose rollout was cleaned up) has NO rollout on disk, so `thread/resume`
        // fails with "no rollout found for thread id …". Without recovery the conversation is stuck
        // un-resumable forever (and the app's retry loop just re-hits it). Fall back to a fresh
        // thread so the chat stays usable — we only lose the empty prior thread's id.
        if (!isNoRolloutError(error)) throw error;
        start = await freshStart();
      }
    } else {
      start = await freshStart();
    }

    this.threadId = start.thread.id;
    this.output.push({
      type: 'session_init',
      sessionId: start.thread.id,
      // On resume, `thread/resume` restores the thread's original model, but
      // turns already honour `modelOverride` (seeded from options.model). Report
      // the override so the reported model matches what turns actually run.
      model: this.modelOverride ?? start.model,
      cwd: start.cwd,
    });
  }

  get id(): string | undefined {
    return this.threadId;
  }

  get events(): AsyncIterable<RockyEvent> {
    return this.output;
  }

  private onNotification(method: string, params: unknown): void {
    const turnId = (params as { turnId?: unknown } | undefined)?.turnId;
    if (typeof turnId === 'string') this.currentTurnId = turnId;

    for (const event of normalizeCodexNotification(method, params)) {
      if (event.type === 'usage') this.latestUsage = event.usage;
      this.output.push(event);
    }

    // A completed turn leaves no active turn; clear the id so a later interrupt()
    // can't target a finished turn. Only clear when it's *this* turn that ended
    // (`turn/completed` carries `turn.id`, not the top-level `turnId` read above)
    // so a late completion can't wipe an already-started next turn's id.
    if (method === 'turn/completed') {
      const completedId = (params as { turn?: { id?: unknown } } | undefined)?.turn?.id;
      if (typeof completedId === 'string' && completedId === this.currentTurnId) {
        this.currentTurnId = undefined;
      }
    }
  }

  send(input: SendInput): void {
    if (!this.threadId) throw new Error('Codex session not initialized');
    const msg = toMessageInput(input);
    // Images ride as `localImage` items (staged to disk); documents ride as
    // their extracted text appended to the prompt. Both are built inline here,
    // so they need no tool call and reach the model regardless of permission
    // mode. See buildCodexInput for the wire mapping and size-limit rationale.
    const { input: turnInput, imageErrors, skippedDocs } = buildCodexInput(msg);
    this.emitAttachmentIssues(imageErrors, skippedDocs);
    const params: TurnStartParams = {
      threadId: this.threadId,
      input: turnInput,
      ...(this.modelOverride ? { model: this.modelOverride } : {}),
      ...(this.effortOverride ? { effort: this.effortOverride } : {}),
      // Only the approval policy is overridable per-turn as a plain string.
      // The sandbox is a tagged-enum set at thread start, not a turn override.
      ...(this.approvalOverride ? { approvalPolicy: this.approvalOverride.approvalPolicy } : {}),
    };
    this.client
      .request<{ turnId?: string }>('turn/start', params)
      .then((res) => {
        if (res?.turnId) this.currentTurnId = res.turnId;
      })
      .catch((error) => {
        // turn/start failing means the turn never ran — surface it as a real error so the user is
        // notified, but don't declare the session dead (no `fatal`): a transport death raises its
        // own fatal error, while a transient RPC failure leaves the session usable for a resend.
        this.output.push({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      });
  }

  /**
   * Surface non-fatal attachment issues (documents with no inlineable text,
   * images that failed to stage) as user-visible, session-alive errors. Shared by
   * {@link send} and {@link steer} so both paths give the same feedback.
   */
  private emitAttachmentIssues(imageErrors: string[], skippedDocs: number): void {
    if (skippedDocs > 0) {
      this.output.push({
        type: 'error',
        message: `Codex could not inline ${skippedDocs} document(s) with no extractable text.`,
        fatal: false,
      });
    }
    if (imageErrors.length > 0) {
      this.output.push({
        type: 'error',
        message: `Codex could not attach ${imageErrors.length} image(s): ${imageErrors.join(', ')}.`,
        fatal: false,
      });
    }
  }

  async steer(input: SendInput): Promise<void> {
    // A real mid-turn steer injects into the RUNNING turn without cancelling it
    // (unlike the interrupt+resend other providers do). Only possible while a turn
    // is active AND steerable; otherwise it degrades to a normal send.
    if (this.threadId && this.currentTurnId) {
      const msg = toMessageInput(input);
      const { input: turnInput, imageErrors, skippedDocs } = buildCodexInput(msg);
      try {
        const res = await this.client.call('turn/steer', {
          threadId: this.threadId,
          input: turnInput,
          expectedTurnId: this.currentTurnId,
        });
        if (res?.turnId) this.currentTurnId = res.turnId;
        // Only report attachment issues on the path that actually delivered the
        // message — the fallback send() below reports them itself, so this avoids
        // double-reporting.
        this.emitAttachmentIssues(imageErrors, skippedDocs);
        return;
      } catch {
        // turn/steer rejects when the turn already finished (expectedTurnId
        // mismatch / no active turn) or the active turn is not steerable (a review
        // or manual-compaction turn). Never lose the user's message — fall through
        // to a normal send, which starts a fresh turn and reports its own issues.
      }
    }
    this.send(input);
  }

  async fork(): Promise<{ threadId: string }> {
    if (!this.threadId) throw new Error('Codex session not initialized');
    // thread/fork copies the source thread's history into a NEW thread and returns
    // a fully-hydrated Thread (structurally identical to thread/resume), so the new
    // thread id is a resume target the caller binds a fresh session to.
    const res = await this.client.call('thread/fork', { threadId: this.threadId });
    return { threadId: res.thread.id };
  }

  async rollback(numTurns: number): Promise<void> {
    if (!this.threadId) throw new Error('Codex session not initialized');
    await this.client.call('thread/rollback', { threadId: this.threadId, numTurns });
  }

  async compact(): Promise<void> {
    if (!this.threadId) throw new Error('Codex session not initialized');
    await this.client.call('thread/compact/start', { threadId: this.threadId });
  }

  async interrupt(): Promise<void> {
    if (!this.threadId || !this.currentTurnId) return;
    try {
      await this.client.request('turn/interrupt', {
        threadId: this.threadId,
        turnId: this.currentTurnId,
      });
    } catch {
      // No active turn / already finished.
    }
  }

  async setModel(model?: string): Promise<void> {
    this.modelOverride = model;
  }

  async setEffort(effort?: ReasoningEffort): Promise<void> {
    this.effortOverride = effort;
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.approvalOverride = mapPermissionMode(mode);
  }

  async usage(): Promise<Usage | undefined> {
    return this.latestUsage;
  }

  async account(): Promise<AccountInfo | undefined> {
    try {
      const res = await this.client.request<GetAccountResponse>('account/read');
      const account = res.account;
      if (!account) return undefined;
      if (account.type === 'chatgpt') {
        return { email: account.email, subscriptionType: account.planType, backend: 'chatgpt' };
      }
      return { backend: account.type };
    } catch {
      return undefined;
    }
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const res = await this.client.request<ModelListResponse>('model/list', {
      includeHidden: false,
    });
    return (res.data ?? [])
      .filter((model) => !model.hidden)
      .map((model) => ({
        id: model.id,
        displayName: model.displayName || model.id,
        description: model.description || undefined,
        reasoningEfforts: model.supportedReasoningEfforts?.map(
          (option) => option.reasoningEffort as ReasoningEffort
        ),
        defaultReasoningEffort: model.defaultReasoningEffort as ReasoningEffort | undefined,
        isDefault: model.isDefault,
      }));
  }

  async close(): Promise<void> {
    this.client.close();
    this.output.close();
  }
}
