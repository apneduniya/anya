// src/provider.ts
import { execFile as execFile2 } from "child_process";
import { promisify as promisify2 } from "util";
import {
  denyAll as denyAll2
} from "@rocky-proxy/core";

// src/auth.ts
import { execFile, spawn as spawn2 } from "child_process";
import { promisify } from "util";
import {
  RockyError,
  withClaudeProfile as withClaudeProfile2
} from "@rocky-proxy/core";

// src/options.ts
function mapMcpServer(config) {
  if (config.type === "http" || config.url && config.type !== "sse") {
    return { type: "http", url: config.url ?? "", headers: config.headers };
  }
  if (config.type === "sse") {
    return { type: "sse", url: config.url ?? "", headers: config.headers };
  }
  return { type: "stdio", command: config.command ?? "", args: config.args, env: config.env };
}
var BASE_ARGS = [
  "--output-format",
  "stream-json",
  "--input-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--permission-prompt-tool",
  "stdio"
];
function buildClaudeArgs(opts) {
  const args = [...BASE_ARGS];
  if (opts.model) args.push("--model", opts.model);
  if (opts.permissionMode) args.push("--permission-mode", opts.permissionMode);
  if (opts.effort) args.push("--effort", opts.effort);
  if (opts.forkFrom) {
    args.push("--resume", opts.forkFrom, "--fork-session");
  } else {
    if (opts.resume) args.push("--resume", opts.resume);
    if (opts.forkSession) args.push("--fork-session");
  }
  if (opts.allowedTools?.length) args.push("--allowedTools", opts.allowedTools.join(","));
  if (opts.disallowedTools?.length) args.push("--disallowedTools", opts.disallowedTools.join(","));
  if (typeof opts.systemPrompt === "string") {
    args.push("--system-prompt", opts.systemPrompt);
  } else if (opts.systemPrompt && "append" in opts.systemPrompt) {
    args.push("--append-system-prompt", opts.systemPrompt.append);
  }
  const mcpServers = Object.fromEntries(
    Object.entries(opts.mcpServers ?? {}).map(([name, cfg]) => [name, mapMcpServer(cfg)])
  );
  args.push("--mcp-config", JSON.stringify({ mcpServers }), "--strict-mcp-config");
  if (opts.agents && Object.keys(opts.agents).length > 0) {
    const agents = Object.fromEntries(
      Object.entries(opts.agents).map(([name, def]) => [
        name,
        { description: def.description, prompt: def.prompt, tools: def.tools, model: def.model }
      ])
    );
    args.push("--agents", JSON.stringify(agents));
  }
  const settings = opts.providerOptions?.settings;
  if (typeof settings === "string") {
    args.push("--settings", settings);
  } else if (settings && typeof settings === "object") {
    args.push("--settings", JSON.stringify(settings));
  }
  return args;
}

// src/transport.ts
import { spawn } from "child_process";
import { createInterface } from "readline";
import { TransportError, withClaudeProfile } from "@rocky-proxy/core";
var CONTROL_REQUEST_TYPES = /* @__PURE__ */ new Set(["control_request", "control_response", "control_cancel_request"]);
var ClaudeCliTransport = class {
  proc;
  rl;
  pending = /* @__PURE__ */ new Map();
  inflightInbound = /* @__PURE__ */ new Map();
  stderr = "";
  closed = false;
  idCounter = 0;
  streamHandler = () => {
  };
  closeHandler = () => {
  };
  canUseTool = async () => ({
    behavior: "deny",
    message: "No permission handler configured."
  });
  constructor(args, options = {}) {
    this.proc = spawn(options.command ?? "claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: options.cwd,
      env: withClaudeProfile(options.env)
    });
    this.rl = createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => this.onLine(line));
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
    });
    this.proc.on("exit", (code) => this.onExit(code));
    this.proc.on(
      "error",
      (error) => this.failAll(new TransportError("claude CLI failed to start", { cause: error }))
    );
  }
  onStream(handler) {
    this.streamHandler = handler;
  }
  onCanUseTool(handler) {
    this.canUseTool = handler;
  }
  /** Invoked once when the CLI process exits unexpectedly. */
  onClose(handler) {
    this.closeHandler = handler;
  }
  /**
   * Queue a user turn on stdin. `content` may be a plain string or a
   * content-block array (e.g. `[{type:'text',text:'…'},{type:'image',…}]`)
   * for adapters that send image attachments. The stream-json wire format
   * accepts the same `MessageParam.content` union as the Agent SDK.
   */
  sendUser(content, sessionId) {
    if (this.closed) return;
    this.write({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      ...sessionId ? { session_id: sessionId } : {}
    });
  }
  /** Send a control request and await the CLI's success response. */
  control(subtype, extra = {}) {
    if (this.closed) return Promise.reject(new TransportError("transport closed"));
    const requestId = `req_${++this.idCounter}_${Date.now().toString(36)}`;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
    });
    this.write({ type: "control_request", request_id: requestId, request: { subtype, ...extra } });
    return promise;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.inflightInbound.values()) controller.abort();
    this.inflightInbound.clear();
    this.failAll(new TransportError("transport closed"));
    this.rl.close();
    this.proc.stdin?.end();
    this.proc.kill();
  }
  write(message) {
    this.proc.stdin.write(`${JSON.stringify(message)}
`);
  }
  onLine(line) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    this.dispatch(message);
  }
  dispatch(message) {
    switch (message.type) {
      case "control_response": {
        const { request_id: id } = message.response;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        if (message.response.subtype === "error") {
          pending.reject(new TransportError(message.response.error ?? "control request failed"));
        } else {
          pending.resolve(message.response.response);
        }
        return;
      }
      case "control_request":
        void this.handleInboundControl(message);
        return;
      case "control_cancel_request":
        this.inflightInbound.get(message.request_id)?.abort();
        this.inflightInbound.delete(message.request_id);
        return;
      case "keep_alive":
      case "transcript_mirror":
        return;
      default:
        if (!CONTROL_REQUEST_TYPES.has(message.type)) {
          this.streamHandler(message);
        }
    }
  }
  async handleInboundControl(message) {
    const { request_id: requestId, request } = message;
    if (request.subtype !== "can_use_tool") {
      this.write({
        type: "control_response",
        response: { subtype: "error", request_id: requestId, error: `Unsupported control subtype '${request.subtype}'` }
      });
      return;
    }
    const controller = new AbortController();
    this.inflightInbound.set(requestId, controller);
    try {
      const result = await this.canUseTool(request, controller.signal);
      if (this.closed) return;
      this.write({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response: result }
      });
    } catch (error) {
      if (this.closed) return;
      this.write({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: error instanceof Error ? error.message : String(error)
        }
      });
    } finally {
      this.inflightInbound.delete(requestId);
    }
  }
  onExit(code) {
    if (this.closed) return;
    this.closed = true;
    const detail = this.stderr.trim();
    const error = new TransportError(
      `claude CLI exited (code ${code ?? "null"})${detail ? `: ${detail}` : ""}`
    );
    this.failAll(error);
    this.closeHandler(code === 0 ? void 0 : error);
  }
  failAll(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
};

// src/usage.ts
function toWindow(w, windowMinutes, label) {
  if (!w || typeof w.utilization !== "number") return void 0;
  const resetsAt = w.resets_at ? Math.floor(Date.parse(w.resets_at) / 1e3) : void 0;
  return {
    usedPercent: w.utilization,
    windowMinutes,
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : void 0,
    label
  };
}
function mapClaudeUsage(resp) {
  if (!resp || resp.rate_limits_available === false) return void 0;
  const limits = resp.rate_limits;
  if (!limits) return void 0;
  const primary = toWindow(limits.five_hour, 300, "5h");
  const secondary = toWindow(limits.seven_day, 10080, "weekly");
  const weeklySonnet = toWindow(limits.seven_day_sonnet, 10080, "weekly-sonnet");
  if (!primary && !secondary && !weeklySonnet) return void 0;
  return {
    primary,
    secondary,
    weeklySonnet,
    planType: resp.subscription_type
  };
}
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("get_usage timed out")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}
async function readRateLimits(env) {
  const transport = new ClaudeCliTransport(buildClaudeArgs({}), { env });
  try {
    await withTimeout(transport.control("initialize", { hooks: {} }), 1e4).catch(
      () => void 0
    );
    const resp = await withTimeout(transport.control("get_usage"), 1e4);
    return mapClaudeUsage(resp);
  } catch {
    return void 0;
  } finally {
    transport.close();
  }
}

// src/auth.ts
var _run = promisify(execFile);
var run = (args, opts) => _run("claude", args, { ...opts, env: withClaudeProfile2(opts?.env) });
var POLL_INTERVAL_MS = 1500;
var LOGIN_TIMEOUT_MS = 5 * 6e4;
var ClaudeCliAuthController = class {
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
    this.loginProc = spawn2("claude", ["auth", "login", "--claudeai"], {
      stdio: "ignore",
      detached: false,
      env: withClaudeProfile2()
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
    const extra = this.apiKey ? { ANTHROPIC_API_KEY: this.apiKey } : void 0;
    return readRateLimits(extra);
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
    case "assistant":
      return normalizeAssistant(message);
    case "user":
      return normalizeUser(message);
    case "result":
      return normalizeResult(message);
    default:
      return [{ type: "raw", provider: "claude-cli", data: message }];
  }
}
function normalizeAssistant(message) {
  const parent = message.parent_tool_use_id ?? void 0;
  const toolCalls = asBlocks(message.message.content).filter((b) => b.type === "tool_use").map(
    (b) => toolUseToEvent({
      id: String(b.id),
      name: String(b.name),
      input: b.input,
      parentToolUseId: parent
    })
  );
  return [...toolCalls, ...contextEvents(message.message.usage, message.message.model)];
}
function normalizeUser(message) {
  return asBlocks(message.message.content).filter((b) => b.type === "tool_result").map((b) => ({
    type: "tool_result",
    id: String(b.tool_use_id),
    output: b.content,
    isError: b.is_error === true
  }));
}
function normalizeResult(message) {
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
function normalizeSystem(message) {
  switch (message.subtype) {
    case "init": {
      const init = message;
      return [
        {
          type: "session_init",
          sessionId: init.session_id,
          model: init.model,
          cwd: init.cwd,
          tools: init.tools,
          slashCommands: init.slash_commands,
          agents: init.agents,
          skills: init.skills,
          mcpServers: init.mcp_servers,
          account: { apiKeySource: init.apiKeySource }
        }
      ];
    }
    case "compact_boundary":
      return [
        {
          type: "compact_boundary",
          reason: message.compact_metadata?.trigger
        }
      ];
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
      return [
        {
          type: "subagent",
          phase: "started",
          agentId: String(message.task_id ?? "")
        }
      ];
    case "task_updated":
      return [
        {
          type: "subagent",
          phase: "update",
          agentId: String(message.task_id ?? "")
        }
      ];
    case "task_notification":
      return [
        {
          type: "subagent",
          phase: "completed",
          agentId: String(message.task_id ?? ""),
          detail: message.summary
        }
      ];
    default:
      return [{ type: "raw", provider: "claude-cli", data: message }];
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
var ClaudeStreamDecoder = class {
  /** The tool_use block currently streaming its input, or null. */
  current = null;
  normalize(message) {
    if (message.type === "stream_event")
      return this.decodeStreamEvent(message);
    return normalizeClaudeMessage(message);
  }
  decodeStreamEvent(message) {
    const event = message.event;
    switch (event.type) {
      case "content_block_start": {
        const block = event.content_block;
        if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          this.current = { id: block.id, name: block.name };
          const parent = message.parent_tool_use_id ?? void 0;
          return [
            {
              type: "tool_call_start",
              id: block.id,
              name: block.name,
              ...parent ? { parentToolUseId: parent } : {}
            }
          ];
        }
        this.current = null;
        return [];
      }
      case "content_block_delta": {
        const delta = event.delta;
        if (!delta) return [];
        if (delta.type === "text_delta" && delta.text)
          return [{ type: "text_delta", text: delta.text }];
        if (delta.type === "thinking_delta" && delta.thinking) {
          return [{ type: "thinking_delta", text: delta.thinking }];
        }
        if (delta.type === "input_json_delta" && delta.partial_json && this.current) {
          return [{ type: "tool_input_delta", id: this.current.id, delta: delta.partial_json }];
        }
        return [];
      }
      case "content_block_stop":
        this.current = null;
        return [];
      default:
        return [];
    }
  }
};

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
function toRequest(req) {
  return {
    id: req.tool_use_id ?? req.tool_name,
    toolName: req.tool_name,
    input: req.input,
    title: req.title,
    displayName: req.display_name,
    description: req.description,
    agentId: req.agent_id,
    suggestions: req.permission_suggestions,
    ...classify(req.tool_name, req.input)
  };
}
function buildCanUseTool(handler) {
  return async (req) => {
    const decision = await handler(toRequest(req));
    const toolUseID = req.tool_use_id;
    if (decision.behavior === "deny") {
      return {
        behavior: "deny",
        message: decision.message ?? "Denied by permission handler.",
        ...decision.interrupt !== void 0 ? { interrupt: decision.interrupt } : {},
        ...toolUseID ? { toolUseID } : {}
      };
    }
    return {
      behavior: "allow",
      updatedInput: decision.updatedInput ?? req.input,
      ...decision.scope === "always" && req.permission_suggestions ? { updatedPermissions: req.permission_suggestions } : {},
      ...toolUseID ? { toolUseID } : {}
    };
  };
}

// src/session.ts
function buildCliContent(msg) {
  const rich = msg.attachments ?? [];
  if (!rich.length) return msg.text;
  const blocks = [];
  if (msg.text) blocks.push({ type: "text", text: msg.text });
  for (const att of rich) {
    if (att.kind === "document") {
      if (att.text != null) {
        blocks.push({ type: "text", text: formatDocumentText(att) });
      } else if (att.base64 && att.mediaType) {
        blocks.push({
          type: "document",
          source: { type: "base64", media_type: att.mediaType, data: att.base64 },
          title: att.name
        });
      }
      continue;
    }
    if (att.kind !== "image") continue;
    blocks.push({
      type: "image",
      source: { type: "base64", media_type: att.mediaType, data: att.data }
    });
  }
  return blocks;
}
var ClaudeCliSession = class {
  provider = "claude-cli";
  sessionId;
  latestUsage;
  latestAccount;
  /** Models reported by the CLI's `initialize` handshake; empty if unsupported. */
  supportedModelsList = [];
  output = new AsyncQueue();
  /** Stateful per-session decoder: correlates streamed tool-input chunks to ids. */
  decoder = new ClaudeStreamDecoder();
  transport;
  ready;
  outputClosed = false;
  constructor(options, handler = denyAll) {
    this.transport = new ClaudeCliTransport(buildClaudeArgs(options), {
      cwd: options.cwd,
      env: options.env
    });
    this.transport.onStream((message) => this.onStream(message));
    this.transport.onCanUseTool(buildCanUseTool(handler));
    this.transport.onClose((error) => this.onClose(error));
    this.ready = this.initialize();
  }
  get id() {
    return this.sessionId;
  }
  get events() {
    return this.output;
  }
  /**
   * Enable the control protocol before the first turn (matches the SDK's
   * handshake). Best-effort: a stream-json CLI without `initialize` support
   * still works, so we don't fail the session if it errors.
   */
  async initialize() {
    try {
      const response = await this.transport.control("initialize", {
        hooks: {}
      });
      this.supportedModelsList = parseCliModels(response?.models);
    } catch {
    }
  }
  onStream(message) {
    for (const event of this.decoder.normalize(message)) {
      if (event.type === "session_init") {
        this.sessionId = event.sessionId;
        this.latestAccount = event.account;
      }
      if (event.type === "usage") this.latestUsage = event.usage;
      this.output.push(event);
    }
  }
  onClose(error) {
    if (this.outputClosed) return;
    if (error) {
      this.output.push({ type: "error", message: error.message, fatal: true });
    }
    this.outputClosed = true;
    this.output.close();
  }
  send(input) {
    const msg = toMessageInput(input);
    const content = buildCliContent(msg);
    void this.ready.then(() => this.transport.sendUser(content, this.sessionId));
  }
  async steer(input) {
    await this.interrupt();
    this.send(input);
  }
  async interrupt() {
    try {
      await this.transport.control("interrupt");
    } catch {
    }
  }
  async setModel(model) {
    await this.transport.control("set_model", { model });
  }
  async setPermissionMode(mode) {
    await this.transport.control("set_permission_mode", { mode });
  }
  async setEffort(_effort) {
  }
  async setMcpServers(servers) {
    const mapped = Object.fromEntries(
      Object.entries(servers).map(([name, cfg]) => [name, mapMcpServer(cfg)])
    );
    let result = { added: [], removed: [], errors: {} };
    try {
      const raw = await this.transport.control("mcp_set_servers", {
        servers: mapped
      });
      if (raw && typeof raw === "object") {
        result = {
          added: Array.isArray(raw.added) ? raw.added : [],
          removed: Array.isArray(raw.removed) ? raw.removed : [],
          errors: raw.errors && typeof raw.errors === "object" ? raw.errors : {}
        };
      }
    } catch {
    }
    const statuses = await this.mcpStatus();
    if (!this.outputClosed) this.output.push({ type: "mcp_status", servers: statuses });
    return result;
  }
  async mcpStatus() {
    try {
      const raw = await this.transport.control("mcp_status");
      const list = Array.isArray(raw) ? raw : raw.servers ?? [];
      return list.map((s) => ({
        name: s.name,
        status: s.status,
        error: s.error,
        toolCount: s.toolCount,
        scope: s.scope
      }));
    } catch {
      return [];
    }
  }
  async usage() {
    return this.latestUsage;
  }
  async account() {
    return this.latestAccount;
  }
  async listModels() {
    await this.ready;
    return this.supportedModelsList;
  }
  async close() {
    this.transport.close();
    this.onClose();
  }
};
function parseCliModels(raw) {
  if (!Array.isArray(raw)) return [];
  const models = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const model = entry;
    if (typeof model.value !== "string" || !model.value) continue;
    models.push({
      id: model.value,
      displayName: typeof model.displayName === "string" ? model.displayName : model.value,
      description: typeof model.description === "string" ? model.description : void 0,
      supportsEffort: typeof model.supportsEffort === "boolean" ? model.supportsEffort : void 0
    });
  }
  return models;
}

// src/provider.ts
var run2 = promisify2(execFile2);
var ClaudeCliProvider = class {
  id = "claude-cli";
  auth = new ClaudeCliAuthController();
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
      // Unique to the direct-CLI path: 5-hour / weekly windows via `get_usage`.
      rateLimits: true,
      reasoningEffort: false,
      // Per-segment context breakdown (system/tools/MCP/messages) is not yet
      // implemented — the binary's control protocol does not currently expose a
      // get_context subtype. Set to true once M4.3 verification confirms support.
      contextBreakdown: false,
      mcpRuntime: true,
      // Image input via content blocks is forwarded to the binary's stream-json
      // channel. The CLI accepts the same MessageParam.content union as the SDK.
      imageInput: true,
      // Native fork via `--resume <id> --fork-session` (Gate-1 verified: mints a
      // fresh session id, carries history, leaves the source intact). SAFETY
      // INVARIANT: this flag also gates session-manager.fork(), but that call
      // short-circuits when the session exposes no live fork() method — and
      // ClaudeCliSession implements none — so no in-process fork is enabled.
      // rollback/compact stay false (no rewind/manual-compact RPC on this path;
      // those capability flags have no runtime consumers). Re-audit session-manager
      // fork() if a live ClaudeCliSession.fork() is ever added.
      nativeFork: true,
      // `--resume <id>` reads a cwd-scoped transcript (~/.claude/projects/<cwd-slug>/),
      // so a fork into a different worktree can't resume the source — callers must
      // fall back to the transcript-clone fork when the fork's cwd differs.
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
    return new ClaudeCliSession(merged, handlers.onPermission ?? denyAll2);
  }
};

// src/profile.ts
import { resolveClaudeConfigDir, withClaudeProfile as withClaudeProfile3 } from "@rocky-proxy/core";
export {
  ClaudeCliAuthController,
  ClaudeCliProvider,
  ClaudeCliSession,
  ClaudeCliTransport,
  ClaudeStreamDecoder,
  buildCanUseTool,
  buildClaudeArgs,
  mapClaudeUsage,
  normalizeClaudeMessage,
  readRateLimits,
  resolveClaudeConfigDir,
  withClaudeProfile3 as withClaudeProfile
};
//# sourceMappingURL=index.js.map