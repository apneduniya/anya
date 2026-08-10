import { buildInitializeCapabilities } from '../capabilities.js';
import { CodexRpcClient } from '../jsonrpc.js';
import type { CodexMethod, ParamsFor, ResponseFor } from '../protocol/methods.js';

const CLIENT_INFO = { name: 'rocky-proxy', title: null, version: '0.1.0' } as const;

/**
 * A complete, typed client for the Codex `app-server` — the package's
 * "every method supported" surface for the app-server-global methods that are
 * NOT thread/turn-scoped (those live on {@link CodexSession}).
 *
 * {@link call} reaches ANY of codex-cli 0.142.5's client methods with typed
 * params + response (derived from the vendored generated `ClientRequest` union
 * and the `methods.ts` response map), so completeness does not depend on
 * hand-writing 90 wrappers. The grouped helpers below are ergonomic shortcuts
 * for the common domains; everything else is `client.call('<method>', params)`.
 *
 * Spawns and initializes its own app-server connection (mirroring
 * {@link CodexAuthController}); call {@link close} when done.
 */
export class CodexClient {
  private constructor(private readonly rpc: CodexRpcClient) {}

  static async start(
    options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
  ): Promise<CodexClient> {
    const rpc = new CodexRpcClient('codex', ['app-server'], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    await rpc.request('initialize', {
      clientInfo: CLIENT_INFO,
      capabilities: buildInitializeCapabilities(),
    });
    rpc.notify('initialized');
    return new CodexClient(rpc);
  }

  /**
   * Invoke ANY client→server method with typed params and a typed response.
   * This is the universal, always-complete entry point — a Codex version bump
   * that adds a method makes it immediately callable here (typed) after a regen.
   */
  call<M extends CodexMethod>(method: M, params: ParamsFor<M>): Promise<ResponseFor<M>> {
    return this.rpc.call(method, params);
  }

  close(): void {
    this.rpc.close();
  }

  // ── Ergonomic domain groups (thin wrappers over `call`) ─────────────────────
  // Not exhaustive — `call('<method>', params)` covers the full 90-method surface.

  /** Thread lifecycle + history (non-turn-scoped). */
  readonly thread = {
    list: (p: ParamsFor<'thread/list'>) => this.call('thread/list', p),
    read: (p: ParamsFor<'thread/read'>) => this.call('thread/read', p),
    fork: (p: ParamsFor<'thread/fork'>) => this.call('thread/fork', p),
    rollback: (p: ParamsFor<'thread/rollback'>) => this.call('thread/rollback', p),
    compactStart: (p: ParamsFor<'thread/compact/start'>) => this.call('thread/compact/start', p),
    archive: (p: ParamsFor<'thread/archive'>) => this.call('thread/archive', p),
    unarchive: (p: ParamsFor<'thread/unarchive'>) => this.call('thread/unarchive', p),
    delete: (p: ParamsFor<'thread/delete'>) => this.call('thread/delete', p),
    setName: (p: ParamsFor<'thread/name/set'>) => this.call('thread/name/set', p),
  };

  /** Jailed filesystem service. */
  readonly fs = {
    readFile: (p: ParamsFor<'fs/readFile'>) => this.call('fs/readFile', p),
    writeFile: (p: ParamsFor<'fs/writeFile'>) => this.call('fs/writeFile', p),
    readDirectory: (p: ParamsFor<'fs/readDirectory'>) => this.call('fs/readDirectory', p),
    getMetadata: (p: ParamsFor<'fs/getMetadata'>) => this.call('fs/getMetadata', p),
    createDirectory: (p: ParamsFor<'fs/createDirectory'>) => this.call('fs/createDirectory', p),
    remove: (p: ParamsFor<'fs/remove'>) => this.call('fs/remove', p),
    copy: (p: ParamsFor<'fs/copy'>) => this.call('fs/copy', p),
  };

  /** Standalone PTY exec surface (distinct from agent tool calls). */
  readonly command = {
    exec: (p: ParamsFor<'command/exec'>) => this.call('command/exec', p),
    write: (p: ParamsFor<'command/exec/write'>) => this.call('command/exec/write', p),
    terminate: (p: ParamsFor<'command/exec/terminate'>) => this.call('command/exec/terminate', p),
    resize: (p: ParamsFor<'command/exec/resize'>) => this.call('command/exec/resize', p),
  };

  /** MCP server management. */
  readonly mcp = {
    statusList: (p: ParamsFor<'mcpServerStatus/list'>) => this.call('mcpServerStatus/list', p),
    toolCall: (p: ParamsFor<'mcpServer/tool/call'>) => this.call('mcpServer/tool/call', p),
    resourceRead: (p: ParamsFor<'mcpServer/resource/read'>) =>
      this.call('mcpServer/resource/read', p),
    oauthLogin: (p: ParamsFor<'mcpServer/oauth/login'>) => this.call('mcpServer/oauth/login', p),
  };

  /** Config + experimental features + permission profiles. */
  readonly config = {
    read: (p: ParamsFor<'config/read'>) => this.call('config/read', p),
    valueWrite: (p: ParamsFor<'config/value/write'>) => this.call('config/value/write', p),
    batchWrite: (p: ParamsFor<'config/batchWrite'>) => this.call('config/batchWrite', p),
    experimentalFeatureList: (p: ParamsFor<'experimentalFeature/list'>) =>
      this.call('experimentalFeature/list', p),
    permissionProfileList: (p: ParamsFor<'permissionProfile/list'>) =>
      this.call('permissionProfile/list', p),
  };

  /** Account, usage, rate limits (complements CodexAuthController). */
  readonly account = {
    read: (p: ParamsFor<'account/read'>) => this.call('account/read', p),
    usageRead: () => this.call('account/usage/read', undefined),
    rateLimitsRead: () => this.call('account/rateLimits/read', undefined),
    workspaceMessagesRead: () => this.call('account/workspaceMessages/read', undefined),
  };

  /** Models + provider capabilities. */
  readonly model = {
    list: (p: ParamsFor<'model/list'>) => this.call('model/list', p),
    providerCapabilitiesRead: (p: ParamsFor<'modelProvider/capabilities/read'>) =>
      this.call('modelProvider/capabilities/read', p),
  };

  /** Skills, hooks, marketplace, plugins. */
  readonly skills = {
    list: (p: ParamsFor<'skills/list'>) => this.call('skills/list', p),
    configWrite: (p: ParamsFor<'skills/config/write'>) => this.call('skills/config/write', p),
    hooksList: (p: ParamsFor<'hooks/list'>) => this.call('hooks/list', p),
  };

  readonly marketplace = {
    add: (p: ParamsFor<'marketplace/add'>) => this.call('marketplace/add', p),
    remove: (p: ParamsFor<'marketplace/remove'>) => this.call('marketplace/remove', p),
    upgrade: (p: ParamsFor<'marketplace/upgrade'>) => this.call('marketplace/upgrade', p),
    pluginList: (p: ParamsFor<'plugin/list'>) => this.call('plugin/list', p),
    appList: (p: ParamsFor<'app/list'>) => this.call('app/list', p),
  };

  /** Everything else Rocky uses ad hoc. */
  readonly misc = {
    fuzzyFileSearch: (p: ParamsFor<'fuzzyFileSearch'>) => this.call('fuzzyFileSearch', p),
    gitDiffToRemote: (p: ParamsFor<'gitDiffToRemote'>) => this.call('gitDiffToRemote', p),
    getConversationSummary: (p: ParamsFor<'getConversationSummary'>) =>
      this.call('getConversationSummary', p),
    getAuthStatus: (p: ParamsFor<'getAuthStatus'>) => this.call('getAuthStatus', p),
    feedbackUpload: (p: ParamsFor<'feedback/upload'>) => this.call('feedback/upload', p),
  };
}
