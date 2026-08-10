// src/provider.ts
import { execFile as execFile2 } from "child_process";
import { promisify as promisify2 } from "util";
import {
  denyAll as denyAll2
} from "@rocky-proxy/core";

// src/auth.ts
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import {
  RockyError,
  withClaudeProfile
} from "@rocky-proxy/core";
var _run = promisify(execFile);
var run = (args, opts) => _run("claude", args, { ...opts, env: withClaudeProfile(opts?.env) });
var POLL_INTERVAL_MS = 1500;
var LOGIN_TIMEOUT_MS = 5 * 6e4;
var ClaudeAuthController = class {
  apiKey = process.env.ANTHROPIC_API_KEY;
  loginProc;
  /** The key to inject into spawned sessions, if the user supplied one. */
  getApiKey() {
    return this.apiKey;
  }
  async status() {
    if (this.apiKey) {
      return { authenticated: true, method: "apiKey", detail: "Using ANTHROPIC_API_KEY" };
    }
    try {
      const { stdout } = await run(["auth", "status", "--json"], { timeout: 15e3 });
      const parsed = parseStatus(stdout);
      if (!parsed) return { authenticated: false, detail: stdout.trim() };
      if (!parsed.loggedIn) return { authenticated: false, detail: "Not logged in." };
      const method = parsed.apiProvider && parsed.apiProvider !== "firstParty" ? "apiKey" : "subscription";
      return {
        authenticated: true,
        method,
        account: {
          email: parsed.email,
          organization: parsed.orgName,
          subscriptionType: parsed.subscriptionType,
          backend: parsed.apiProvider
        },
        detail: [parsed.authMethod, parsed.subscriptionType].filter(Boolean).join(" \xB7 ")
      };
    } catch (error) {
      return { authenticated: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
  async startLogin(options) {
    const status = await this.status();
    if (status.authenticated) return { kind: "complete", status };
    if (options?.method === "apiKey") {
      return {
        kind: "apiKey",
        instructions: "Paste an Anthropic API key (Console billing) \u2014 kept only in this process."
      };
    }
    this.loginProc?.kill();
    this.loginProc = spawn("claude", ["auth", "login", "--claudeai"], {
      stdio: "ignore",
      detached: false,
      env: withClaudeProfile()
      // spawn() has no wrapper; apply explicitly
    });
    return {
      kind: "browser",
      instructions: "A browser window is opening to sign in to your Claude account. Complete sign-in there \u2014 this page will update automatically."
    };
  }
  async awaitLogin(_loginId, signal) {
    const deadline = LOGIN_TIMEOUT_MS / POLL_INTERVAL_MS;
    for (let i = 0; i < deadline; i++) {
      if (signal?.aborted) throw new RockyError("Login wait aborted.", "aborted");
      const status = await this.status();
      if (status.authenticated) {
        this.loginProc = void 0;
        return status;
      }
      await delay(POLL_INTERVAL_MS, signal);
    }
    return { authenticated: false, detail: "Login timed out. Try again." };
  }
  async cancelLogin(_loginId) {
    this.loginProc?.kill();
    this.loginProc = void 0;
  }
  async setApiKey(key) {
    this.apiKey = key.trim();
    return { authenticated: true, method: "apiKey" };
  }
  async rateLimits() {
    return void 0;
  }
  async logout() {
    this.apiKey = void 0;
    this.loginProc?.kill();
    this.loginProc = void 0;
    try {
      await run(["auth", "logout"], { timeout: 15e3 });
    } catch {
    }
  }
};
function parseStatus(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return void 0;
  try {
    return JSON.parse(trimmed);
  } catch {
    return void 0;
  }
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new RockyError("Login wait aborted.", "aborted"));
      },
      { once: true }
    );
  });
}

// src/session.ts
import {
  AsyncQueue,
  denyAll,
  formatDocumentText,
  toMessageInput
} from "@rocky-proxy/core";
import {
  query
} from "@anthropic-ai/claude-agent-sdk";

// src/options.ts
import { withClaudeProfile as withClaudeProfile2 } from "@rocky-proxy/core";
function mapMcpServer(config) {
  if (config.type === "http" || config.url && config.type !== "sse") {
    return { type: "http", url: config.url ?? "", headers: config.headers };
  }
  if (config.type === "sse") {
    return { type: "sse", url: config.url ?? "", headers: config.headers };
  }
  return {
    type: "stdio",
    command: config.command ?? "",
    args: config.args,
    env: config.env
  };
}
function mapClaudeOptions(opts) {
  const mapped = {
    includePartialMessages: true
  };
  if (opts.cwd !== void 0) mapped.cwd = opts.cwd;
  if (opts.model !== void 0) mapped.model = opts.model;
  if (opts.permissionMode !== void 0) mapped.permissionMode = opts.permissionMode;
  if (opts.allowedTools !== void 0) mapped.allowedTools = opts.allowedTools;
  if (opts.disallowedTools !== void 0) mapped.disallowedTools = opts.disallowedTools;
  if (opts.skills !== void 0) mapped.skills = opts.skills;
  if (opts.effort !== void 0) mapped.effort = opts.effort;
  if (opts.forkFrom !== void 0) {
    mapped.resume = opts.forkFrom;
    mapped.forkSession = true;
  } else {
    if (opts.resume !== void 0) mapped.resume = opts.resume;
    if (opts.forkSession !== void 0) mapped.forkSession = opts.forkSession;
  }
  if (opts.mcpServers !== void 0) {
    mapped.mcpServers = Object.fromEntries(
      Object.entries(opts.mcpServers).map(([name, cfg]) => [name, mapMcpServer(cfg)])
    );
  }
  if (opts.agents !== void 0) {
    mapped.agents = Object.fromEntries(
      Object.entries(opts.agents).map(([name, def]) => [
        name,
        { description: def.description, prompt: def.prompt, tools: def.tools, model: def.model }
      ])
    );
  }
  if (typeof opts.systemPrompt === "string") {
    mapped.systemPrompt = opts.systemPrompt;
  } else if (opts.systemPrompt && "append" in opts.systemPrompt) {
    mapped.systemPrompt = {
      type: "preset",
      preset: "claude_code",
      append: opts.systemPrompt.append
    };
  }
  mapped.env = withClaudeProfile2(opts.env);
  return { ...mapped, ...opts.providerOptions };
}

// src/normalize.ts
import { buildContextWindow, toolUseToEvent } from "@rocky-proxy/core";
function mapUsage(raw, costUsd) {
  if (!raw && costUsd === void 0) return void 0;
  const input = raw?.input_tokens;
  const output = raw?.output_tokens;
  const cacheRead = raw?.cache_read_input_tokens;
  const cacheCreate = raw?.cache_creation_input_tokens;
  const total = [input, output, cacheRead, cacheCreate].reduce(
    (acc, n) => n === void 0 ? acc : (acc ?? 0) + n,
    void 0
  );
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheCreate,
    totalTokens: total,
    costUsd
  };
}
function asBlocks(content) {
  return Array.isArray(content) ? content : [];
}
function contextEvents(usage, model) {
  if (!usage) return [];
  const used = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  const context = buildContextWindow(used, { model });
  return context ? [{ type: "context", context }] : [];
}
function normalizeClaudeMessage(message) {
  switch (message.type) {
    case "system":
      return normalizeSystem(message);
    case "stream_event":
      return normalizeStreamEvent(message);
    case "assistant": {
      const parent = message.parent_tool_use_id ?? void 0;
      const toolCalls = asBlocks(message.message.content).filter((b) => b.type === "tool_use").map(
        (b) => toolUseToEvent({ id: String(b.id), name: String(b.name), input: b.input, parentToolUseId: parent })
      );
      return [...toolCalls, ...contextEvents(message.message.usage, message.message.model)];
    }
    case "user":
      return asBlocks(message.message.content).filter((b) => b.type === "tool_result").map((b) => ({
        type: "tool_result",
        id: String(b.tool_use_id),
        output: b.content,
        isError: b.is_error === true
      }));
    case "result": {
      const usage = mapUsage(message.usage, message.total_cost_usd);
      const events = [];
      if (usage) events.push({ type: "usage", usage });
      events.push({
        type: "result",
        subtype: message.subtype === "success" ? "success" : "error",
        text: message.subtype === "success" ? message.result : void 0,
        usage,
        durationMs: message.duration_ms,
        numTurns: message.num_turns,
        isError: message.is_error
      });
      return events;
    }
    default:
      return [{ type: "raw", provider: "claude", data: message }];
  }
}
function normalizeSystem(message) {
  switch (message.subtype) {
    case "init":
      return [
        {
          type: "session_init",
          sessionId: message.session_id,
          model: message.model,
          cwd: message.cwd,
          tools: message.tools,
          slashCommands: message.slash_commands,
          agents: message.agents,
          skills: message.skills,
          mcpServers: message.mcp_servers,
          account: { apiKeySource: message.apiKeySource }
        }
      ];
    case "compact_boundary":
      return [{ type: "compact_boundary", reason: message.compact_metadata?.trigger }];
    case "commands_changed":
      return [
        {
          type: "commands_changed",
          slashCommands: (message.commands ?? []).map(
            (c) => typeof c === "string" ? c : String(c.name ?? "")
          )
        }
      ];
    case "task_started":
      return [{ type: "subagent", phase: "started", agentId: message.task_id }];
    case "task_updated":
      return [{ type: "subagent", phase: "update", agentId: message.task_id }];
    case "task_notification":
      return [
        {
          type: "subagent",
          phase: "completed",
          agentId: message.task_id,
          detail: message.summary
        }
      ];
    default:
      return [{ type: "raw", provider: "claude", data: message }];
  }
}
function normalizeStreamEvent(message) {
  const event = message.event;
  if (event.type !== "content_block_delta" || !event.delta) return [];
  if (event.delta.type === "text_delta" && event.delta.text) {
    return [{ type: "text_delta", text: event.delta.text }];
  }
  if (event.delta.type === "thinking_delta" && event.delta.thinking) {
    return [{ type: "thinking_delta", text: event.delta.thinking }];
  }
  return [];
}

// src/permissions.ts
var FILE_EDIT_TOOLS = /* @__PURE__ */ new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
function classify(toolName, input) {
  if (toolName === "Bash") {
    return { kind: "command", command: typeof input.command === "string" ? input.command : void 0 };
  }
  if (FILE_EDIT_TOOLS.has(toolName)) {
    const path = input.file_path ?? input.notebook_path;
    return { kind: "file_change", paths: typeof path === "string" ? [path] : void 0 };
  }
  if (toolName === "AskUserQuestion") {
    const questions = Array.isArray(input.questions) ? input.questions : void 0;
    return { kind: "user_input", questions };
  }
  return { kind: "tool" };
}
function toRequest(toolName, input, options) {
  return {
    id: options.toolUseID,
    toolName,
    input,
    title: options.title,
    displayName: options.displayName,
    description: options.description,
    agentId: options.agentID,
    ...classify(toolName, input)
  };
}
function buildCanUseTool(handler) {
  return async (toolName, input, options) => {
    const decision = await handler(toRequest(toolName, input, options));
    if (decision.behavior === "deny") {
      return {
        behavior: "deny",
        message: decision.message ?? "Denied by permission handler.",
        ...decision.interrupt !== void 0 ? { interrupt: decision.interrupt } : {}
      };
    }
    const result = {
      behavior: "allow",
      updatedInput: decision.updatedInput ?? input
    };
    if (decision.scope === "always" && options.suggestions) {
      result.updatedPermissions = options.suggestions;
    }
    return result;
  };
}

// src/session.ts
function buildClaudeContent(msg) {
  const rich = msg.attachments ?? [];
  if (!rich.length) return msg.text;
  const blocks = [];
  if (msg.text) blocks.push({ type: "text", text: msg.text });
  for (const att of rich) {
    if (att.kind === "image") {
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: att.mediaType, data: att.data }
      });
    } else if (att.kind === "document") {
      if (att.base64 && att.mediaType) {
        blocks.push({
          type: "document",
          source: { type: "base64", media_type: att.mediaType, data: att.base64 },
          title: att.name
        });
      } else {
        blocks.push({ type: "text", text: formatDocumentText(att) });
      }
    }
  }
  return blocks;
}
function mapAccount(info) {
  return {
    email: info.email,
    organization: info.organization,
    subscriptionType: info.subscriptionType,
    apiKeySource: info.apiKeySource ?? info.tokenSource,
    backend: info.apiProvider
  };
}
var ClaudeSession = class {
  provider = "claude";
  sessionId;
  latestUsage;
  input = new AsyncQueue();
  output = new AsyncQueue();
  abort = new AbortController();
  query;
  pumpDone;
  constructor(options, handler = denyAll) {
    this.query = query({
      prompt: this.inputIterable(),
      options: {
        ...mapClaudeOptions(options),
        canUseTool: buildCanUseTool(handler),
        abortController: this.abort
      }
    });
    this.pumpDone = this.pump();
  }
  get id() {
    return this.sessionId;
  }
  get events() {
    return this.output;
  }
  async *inputIterable() {
    for await (const message of this.input) yield message;
  }
  async pump() {
    try {
      for await (const message of this.query) {
        for (const event of normalizeClaudeMessage(message)) {
          if (event.type === "session_init") this.sessionId = event.sessionId;
          if (event.type === "usage") this.latestUsage = event.usage;
          this.output.push(event);
        }
      }
    } catch (error) {
      if (!this.abort.signal.aborted) {
        this.output.push({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
          fatal: true
        });
      }
    } finally {
      this.output.close();
    }
  }
  send(input) {
    const msg = toMessageInput(input);
    const content = buildClaudeContent(msg);
    this.input.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      ...this.sessionId ? { session_id: this.sessionId } : {}
    });
  }
  async steer(input) {
    await this.interrupt();
    this.send(input);
  }
  async interrupt() {
    try {
      await this.query.interrupt();
    } catch {
    }
  }
  async setModel(model) {
    await this.query.setModel(model);
  }
  async setPermissionMode(mode) {
    await this.query.setPermissionMode(mode);
  }
  async setEffort(_effort) {
  }
  async setMcpServers(servers) {
    const mapped = Object.fromEntries(
      Object.entries(servers).map(([name, cfg]) => [name, mapMcpServer(cfg)])
    );
    const result = await this.query.setMcpServers(mapped);
    const statuses = await this.mcpStatus();
    this.output.push({ type: "mcp_status", servers: statuses });
    return result;
  }
  async mcpStatus() {
    const raw = await this.query.mcpServerStatus();
    return raw.map((s) => ({
      name: s.name,
      status: s.status,
      error: s.error,
      toolCount: Array.isArray(s.tools) ? s.tools.length : void 0,
      scope: s.scope
    }));
  }
  async usage() {
    return this.latestUsage;
  }
  async account() {
    try {
      return mapAccount(await this.query.accountInfo());
    } catch {
      return void 0;
    }
  }
  async listModels() {
    const models = await this.query.supportedModels();
    return models.map((model) => ({
      id: model.value,
      displayName: model.displayName || model.value,
      description: model.description || void 0,
      supportsEffort: model.supportsEffort
    }));
  }
  async close() {
    this.input.close();
    this.abort.abort();
    await this.pumpDone;
  }
};

// src/provider.ts
var run2 = promisify2(execFile2);
var ClaudeProvider = class {
  id = "claude";
  auth = new ClaudeAuthController();
  capabilities() {
    return {
      streamingDeltas: true,
      mcp: true,
      skills: true,
      // Claude receives skills as injected `<skill>` text, not native items.
      nativeSkills: false,
      subagents: true,
      cost: true,
      fork: true,
      loginMethods: ["browser", "apiKey"],
      rateLimits: false,
      reasoningEffort: false,
      contextBreakdown: false,
      mcpRuntime: true,
      imageInput: true,
      // Native fork via the Agent SDK's forkSession (resume + branch). Parity
      // with claude-cli; this SDK provider is not routed in prod. rollback/compact
      // stay false — no rewind/manual-compaction RPC on this path.
      nativeFork: true,
      // The SDK maps forkFrom → resume, which is cwd-scoped like the CLI. Moot in
      // prod (this adapter isn't routed and has no live fork()), but kept truthful.
      nativeForkCwdScoped: true,
      rollback: false,
      compact: false
    };
  }
  async isAvailable() {
    try {
      await run2("claude", ["--version"], { timeout: 15e3 });
      return true;
    } catch {
      return false;
    }
  }
  async createSession(options, handlers = {}) {
    const apiKey = this.auth.getApiKey();
    const merged = apiKey ? { ...options, env: { ...options.env, ANTHROPIC_API_KEY: apiKey } } : options;
    return new ClaudeSession(merged, handlers.onPermission ?? denyAll2);
  }
};
export {
  ClaudeAuthController,
  ClaudeProvider,
  ClaudeSession,
  buildCanUseTool,
  mapClaudeOptions,
  normalizeClaudeMessage
};
//# sourceMappingURL=index.js.map