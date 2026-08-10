// src/provider.ts
import { execFile } from "child_process";
import { promisify } from "util";
import {
  denyAll as denyAll2
} from "@rocky-proxy/core";

// src/auth.ts
import {
  RockyError
} from "@rocky-proxy/core";

// src/jsonrpc.ts
import { spawn } from "child_process";
import { createInterface } from "readline";
import { TransportError } from "@rocky-proxy/core";
var METHOD_NOT_FOUND = -32601;
var CodexRpcClient = class {
  proc;
  rl;
  pending = /* @__PURE__ */ new Map();
  nextId = 1;
  stderr = "";
  closed = false;
  notificationHandler = () => {
  };
  serverRequestHandler = async () => {
    throw new TransportError("No server-request handler registered");
  };
  constructor(command = "codex", args = ["app-server"], options = {}) {
    this.proc = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: options.cwd,
      env: options.env ?? process.env
    });
    this.rl = createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => this.onLine(line));
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
    });
    this.proc.on("exit", (code) => this.onExit(code));
    this.proc.on(
      "error",
      (error) => this.failAll(new TransportError("codex app-server failed to start", { cause: error }))
    );
  }
  onNotification(handler) {
    this.notificationHandler = handler;
  }
  onServerRequest(handler) {
    this.serverRequestHandler = handler;
  }
  request(method, params) {
    if (this.closed) return Promise.reject(new TransportError("client closed"));
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.write({ jsonrpc: "2.0", id, method, params });
    return promise;
  }
  /**
   * Typed request: `params` and the resolved value are derived from the
   * generated protocol (see {@link ParamsFor} / {@link ResponseFor}). Prefer
   * this over {@link request} for app-server methods so a Codex version bump
   * surfaces param/response drift at compile time. Methods whose response is not
   * yet mapped resolve to `unknown`.
   */
  call(method, params) {
    return this.request(method, params);
  }
  notify(method, params) {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new TransportError("client closed"));
    this.rl.close();
    this.proc.kill();
  }
  write(message) {
    this.proc.stdin.write(`${JSON.stringify(message)}
`);
  }
  onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    void this.dispatch(message);
  }
  async dispatch(message) {
    const hasId = "id" in message && message.id !== void 0;
    const hasMethod = "method" in message && typeof message.method === "string";
    if (hasId && !hasMethod) {
      const response = message;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      if (response.error) pending.reject(new TransportError(response.error.message));
      else pending.resolve(response.result);
      return;
    }
    if (hasId && hasMethod) {
      const req = message;
      try {
        const result = await this.serverRequestHandler(req.method, req.params);
        this.write({ jsonrpc: "2.0", id: req.id, result });
      } catch (error) {
        this.write({
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: METHOD_NOT_FOUND,
            message: error instanceof Error ? error.message : String(error)
          }
        });
      }
      return;
    }
    if (hasMethod) {
      const note = message;
      this.notificationHandler(note.method, note.params);
    }
  }
  onExit(code) {
    if (this.closed) return;
    this.closed = true;
    const detail = this.stderr.trim();
    this.failAll(
      new TransportError(
        `codex app-server exited (code ${code ?? "null"})${detail ? `: ${detail}` : ""}`
      )
    );
  }
  failAll(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
};

// src/auth.ts
var CLIENT_INFO = { name: "rocky-proxy", title: null, version: "0.1.0" };
var CodexAuthController = class {
  client;
  connecting;
  pending = /* @__PURE__ */ new Map();
  latestRateLimits;
  /** Lazily spawn + initialize the app-server connection, reusing it thereafter. */
  async rpc() {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const client = new CodexRpcClient("codex", ["app-server"]);
      client.onNotification((method, params) => this.onNotification(method, params));
      await client.request("initialize", { clientInfo: CLIENT_INFO, capabilities: null });
      client.notify("initialized");
      this.client = client;
      return client;
    })();
    try {
      return await this.connecting;
    } catch (error) {
      this.connecting = void 0;
      throw error;
    }
  }
  onNotification(method, params) {
    if (method === "account/login/completed") {
      const note = params;
      const finish = (entry) => {
        if (note.success) void this.status().then(entry.settle, entry.fail);
        else entry.settle({ authenticated: false, detail: note.error ?? "Login failed." });
      };
      if (note.loginId && this.pending.has(note.loginId)) {
        finish(this.pending.get(note.loginId));
      } else {
        for (const entry of this.pending.values()) finish(entry);
      }
    } else if (method === "account/rateLimits/updated") {
      const snap = params.rateLimits;
      if (snap) this.latestRateLimits = mapRateLimits(snap);
    }
  }
  async status() {
    try {
      const client = await this.rpc();
      const { account } = await client.request("account/read", {});
      if (!account) return { authenticated: false, detail: "Not signed in to Codex." };
      if (account.type === "chatgpt") {
        return {
          authenticated: true,
          method: "subscription",
          account: { email: account.email, subscriptionType: account.planType, backend: "chatgpt" },
          detail: `ChatGPT \xB7 ${account.planType}`
        };
      }
      if (account.type === "apiKey") {
        return { authenticated: true, method: "apiKey", detail: "Using API key." };
      }
      return { authenticated: true, method: "unknown", detail: account.type };
    } catch (error) {
      return {
        authenticated: false,
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }
  async startLogin(options) {
    const status = await this.status();
    if (status.authenticated) return { kind: "complete", status };
    if (options?.method === "apiKey") {
      return {
        kind: "apiKey",
        instructions: "Paste an OpenAI API key. It is sent to the local Codex app-server only."
      };
    }
    const client = await this.rpc();
    if (options?.method === "browser") {
      const res2 = await client.request("account/login/start", {
        type: "chatgpt"
      });
      if (res2.type !== "chatgpt")
        throw new RockyError("Unexpected login response from Codex.", "login_failed");
      this.track(res2.loginId);
      return {
        kind: "url",
        url: res2.authUrl,
        loginId: res2.loginId,
        instructions: "Open this URL to sign in with ChatGPT. This page completes automatically."
      };
    }
    const res = await client.request("account/login/start", {
      type: "chatgptDeviceCode"
    });
    if (res.type !== "chatgptDeviceCode") {
      throw new RockyError("Unexpected login response from Codex.", "login_failed");
    }
    this.track(res.loginId);
    return {
      kind: "url",
      url: res.verificationUrl,
      verificationCode: res.userCode,
      loginId: res.loginId,
      instructions: "Open the URL, sign in, and enter the code shown. This completes automatically."
    };
  }
  /** Register a pending login keyed by id so the completion notification can settle it. */
  track(loginId) {
    let settle;
    let fail;
    const promise = new Promise((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    this.pending.set(loginId, { promise, settle, fail });
  }
  async awaitLogin(loginId, signal) {
    const entry = loginId ? this.pending.get(loginId) : [...this.pending.values()][0];
    if (!entry) return this.status();
    try {
      if (!signal) return await entry.promise;
      return await Promise.race([
        entry.promise,
        new Promise((_, reject) => {
          if (signal.aborted) reject(new RockyError("Login wait aborted.", "aborted"));
          signal.addEventListener(
            "abort",
            () => reject(new RockyError("Login wait aborted.", "aborted")),
            {
              once: true
            }
          );
        })
      ]);
    } finally {
      if (loginId) this.pending.delete(loginId);
    }
  }
  async cancelLogin(loginId) {
    const id = loginId ?? [...this.pending.keys()][0];
    if (!id) return;
    const entry = this.pending.get(id);
    this.pending.delete(id);
    entry?.settle({ authenticated: false, detail: "Login cancelled." });
    try {
      const client = await this.rpc();
      await client.request("account/login/cancel", { loginId: id });
    } catch {
    }
  }
  async setApiKey(key) {
    const client = await this.rpc();
    await client.request("account/login/start", {
      type: "apiKey",
      apiKey: key.trim()
    });
    return this.status();
  }
  async rateLimits() {
    try {
      const client = await this.rpc();
      const res = await client.request(
        "account/rateLimits/read",
        void 0
      );
      this.latestRateLimits = mapRateLimits(res.rateLimits);
      return this.latestRateLimits;
    } catch {
      return this.latestRateLimits;
    }
  }
  async logout() {
    try {
      const client = await this.rpc();
      await client.request("account/logout", void 0);
    } catch {
    } finally {
      this.latestRateLimits = void 0;
      this.client?.close();
      this.client = void 0;
      this.connecting = void 0;
    }
  }
};
function windowLabel(minutes, fallback) {
  if (minutes == null) return fallback;
  if (minutes % 10080 === 0) return minutes === 10080 ? "weekly" : `${minutes / 10080}w`;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
function mapWindow(w, fallback) {
  if (!w) return void 0;
  return {
    usedPercent: w.usedPercent,
    windowMinutes: w.windowDurationMins ?? void 0,
    resetsAt: w.resetsAt ?? void 0,
    label: windowLabel(w.windowDurationMins, fallback)
  };
}
function mapRateLimits(snap) {
  return {
    primary: mapWindow(snap.primary, "primary"),
    secondary: mapWindow(snap.secondary, "weekly"),
    credits: snap.credits ? {
      hasCredits: snap.credits.hasCredits,
      unlimited: snap.credits.unlimited,
      balance: snap.credits.balance ?? void 0
    } : void 0,
    planType: snap.planType ?? void 0
  };
}

// src/session.ts
import {
  AsyncQueue,
  denyAll,
  toMessageInput
} from "@rocky-proxy/core";

// src/approvals.ts
import {
  TransportError as TransportError2
} from "@rocky-proxy/core";
function toApprovalDecision(decision) {
  if (decision.behavior === "deny") return decision.interrupt ? "cancel" : "decline";
  return decision.scope === "always" ? "acceptForSession" : "accept";
}
function toReviewDecision(decision) {
  if (decision.behavior === "deny") return decision.interrupt ? "abort" : "denied";
  return decision.scope === "always" ? "approved_for_session" : "approved";
}
async function handleCodexServerRequest(method, params, handler) {
  const m = method;
  switch (m) {
    case "item/commandExecution/requestApproval": {
      const p = params;
      const req = {
        id: p.itemId,
        kind: "command",
        toolName: "shell",
        input: { command: p.command },
        command: p.command ?? void 0,
        title: p.reason ?? void 0
      };
      return { decision: toApprovalDecision(await handler(req)) };
    }
    case "item/fileChange/requestApproval": {
      const p = params;
      const req = {
        id: p.itemId,
        kind: "file_change",
        toolName: "apply_patch",
        input: {},
        title: p.reason ?? void 0
      };
      return { decision: toApprovalDecision(await handler(req)) };
    }
    // Legacy v1 approval methods, mapped for safety on older flows.
    case "execCommandApproval":
    case "applyPatchApproval": {
      const p = params;
      const req = {
        id: "legacy",
        kind: method === "execCommandApproval" ? "command" : "file_change",
        toolName: method === "execCommandApproval" ? "shell" : "apply_patch",
        input: { command: p.command },
        command: p.command,
        title: p.reason
      };
      return { decision: toReviewDecision(await handler(req)) };
    }
    case "item/tool/requestUserInput": {
      const p = params;
      const req = {
        id: p.itemId,
        kind: "user_input",
        toolName: "ask_user",
        input: { questions: p.questions },
        questions: p.questions
      };
      const decision = await handler(req);
      const answers = decision.behavior === "allow" && decision.updatedInput?.answers ? decision.updatedInput.answers : {};
      return { answers };
    }
    case "item/permissions/requestApproval": {
      const p = params;
      const req = {
        id: p.itemId,
        kind: "command",
        toolName: "permissions",
        escalation: true,
        input: { permissions: p.permissions },
        title: p.reason ?? "Grant additional network / filesystem access"
      };
      const decision = await handler(req);
      if (decision.behavior === "deny") {
        return { permissions: {}, scope: "turn" };
      }
      const granted = {
        network: p.permissions.network ?? void 0,
        fileSystem: p.permissions.fileSystem ?? void 0
      };
      return {
        permissions: granted,
        scope: decision.scope === "always" ? "session" : "turn"
      };
    }
    case "mcpServer/elicitation/request": {
      const p = params;
      const req = {
        id: `${p.serverName}:elicitation`,
        kind: "user_input",
        toolName: p.serverName,
        input: { message: p.message },
        title: p.message,
        questions: [{ id: "response", question: p.message, options: [] }]
      };
      const decision = await handler(req);
      if (decision.behavior !== "allow") {
        return {
          action: "decline",
          content: null,
          _meta: null
        };
      }
      return {
        action: "accept",
        content: decision.updatedInput?.content ?? null,
        _meta: null
      };
    }
    case "item/tool/call": {
      return {
        contentItems: [{ type: "inputText", text: "No client-side tool handler is registered." }],
        success: false
      };
    }
    case "attestation/generate":
      throw new TransportError2(
        "Codex requested an attestation token, but rocky-proxy declares requestAttestation:false."
      );
    case "account/chatgptAuthTokens/refresh":
      throw new TransportError2(
        "Codex requested a ChatGPT auth-token refresh, which rocky-proxy cannot service (unsupported auth mode)."
      );
    default: {
      const _exhaustive = m;
      throw new TransportError2(`Unhandled Codex server request: ${String(_exhaustive)}`);
    }
  }
}

// src/attachments.ts
import { createHash } from "crypto";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import {
  formatDocumentText
} from "@rocky-proxy/core";
var MEDIA_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp"
};
function codexUploadsDir() {
  return join(tmpdir(), "rocky-codex-uploads");
}
function stageCodexImage(att, dir = codexUploadsDir()) {
  const bytes = Buffer.from(att.data, "base64");
  const ext = MEDIA_EXT[att.mediaType] ?? "png";
  const name = `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.${ext}`;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  if (!existsSync(file)) writeFileSync(file, bytes);
  return file;
}
function buildCodexInput(msg, dir = codexUploadsDir()) {
  const { text } = msg;
  const atts = msg.attachments ?? [];
  let skippedDocs = 0;
  const input = [];
  if (text) input.push({ type: "text", text, text_elements: [] });
  for (const skill of msg.skills ?? []) {
    input.push({ type: "skill", name: skill.name, path: skill.path });
  }
  const imageErrors = [];
  for (const att of atts) {
    if (att.kind === "document") {
      if (att.text != null) {
        input.push({ type: "text", text: formatDocumentText(att), text_elements: [] });
      } else {
        skippedDocs++;
      }
      continue;
    }
    if (att.kind === "image") {
      try {
        input.push({ type: "localImage", path: stageCodexImage(att, dir) });
      } catch {
        imageErrors.push(att.name ?? "image");
      }
      continue;
    }
    if (att.kind === "file") {
      input.push({ type: "mention", name: basename(att.path), path: att.path });
      continue;
    }
  }
  if (input.length === 0) input.push({ type: "text", text: "", text_elements: [] });
  return { input, imageErrors, skippedDocs };
}

// src/normalize.ts
import { buildContextWindow } from "@rocky-proxy/core";
function webSearchQuery(item) {
  if (item.query) return item.query;
  const action = item.action;
  if (!action) return "";
  switch (action.type) {
    case "search":
      return action.query ?? action.queries?.[0] ?? "";
    case "openPage":
    case "findInPage":
      return action.url ?? "";
    default:
      return "";
  }
}
function webPageUrl(item) {
  const action = item.action;
  if (action && (action.type === "openPage" || action.type === "findInPage") && action.url) {
    return action.url;
  }
  return null;
}
function webSearchQueries(item) {
  const action = item.action;
  if (action?.type === "search" && action.queries?.length) {
    return action.queries.filter((q) => typeof q === "string" && q.length > 0);
  }
  const single = webSearchQuery(item);
  return single ? [single] : [];
}
function parseCommandActions(actions) {
  const out = [];
  for (const action of actions) {
    switch (action.type) {
      case "read":
        out.push({ type: "read", path: action.path, name: action.name });
        break;
      case "listFiles":
        out.push({ type: "list", ...action.path ? { path: action.path } : {} });
        break;
      case "search":
        out.push({
          type: "search",
          ...action.query ? { query: action.query } : {},
          ...action.path ? { path: action.path } : {}
        });
        break;
      default:
        break;
    }
  }
  return out;
}
function describeCommandAction(action) {
  switch (action.type) {
    case "read":
      return `Read ${action.name || action.path}`;
    case "listFiles":
      return action.path ? `List ${action.path}` : "List files";
    case "search":
      return [
        "Search",
        action.query ? `"${action.query}"` : "",
        action.path ? `in ${action.path}` : ""
      ].filter(Boolean).join(" ");
    default:
      return "";
  }
}
function commandCallInput(item) {
  const input = { command: item.command };
  if (item.cwd) input.cwd = item.cwd;
  const commandActions = item.commandActions ?? [];
  const actions = commandActions.map(describeCommandAction).filter(Boolean);
  if (actions.length > 0) input.actions = actions;
  const parsedActions = parseCommandActions(commandActions);
  if (parsedActions.length > 0) input.parsedActions = parsedActions;
  return input;
}
function withDuration(event, durationMs) {
  return durationMs == null ? event : { ...event, durationMs };
}
function dynamicToolOutput(items) {
  if (!items) return "";
  return items.map((item) => item.type === "inputText" ? item.text : item.imageUrl).join("\n");
}
function dynamicToolName(item) {
  return item.namespace ? `${item.namespace}__${item.tool}` : item.tool;
}
function mapUsage(note) {
  const total = note.tokenUsage.total;
  return {
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    cacheReadTokens: total.cachedInputTokens,
    reasoningTokens: total.reasoningOutputTokens,
    totalTokens: total.totalTokens,
    contextWindow: note.tokenUsage.modelContextWindow ?? void 0
  };
}
function tokenUsageEvents(note) {
  const events = [{ type: "usage", usage: mapUsage(note) }];
  const used = note.tokenUsage.last?.inputTokens ?? 0;
  const context = buildContextWindow(used, { reportedWindow: note.tokenUsage.modelContextWindow });
  if (context) events.push({ type: "context", context });
  return events;
}
function itemStarted(item) {
  switch (item.type) {
    case "commandExecution":
      return [{ type: "tool_call", id: item.id, name: "shell", input: commandCallInput(item) }];
    case "fileChange":
      return [
        { type: "tool_call", id: item.id, name: "apply_patch", input: { changes: item.changes } }
      ];
    case "mcpToolCall":
      return [
        {
          type: "tool_call",
          id: item.id,
          name: `mcp__${item.server}__${item.tool}`,
          input: item.arguments
        }
      ];
    case "dynamicToolCall":
      return [
        { type: "tool_call", id: item.id, name: dynamicToolName(item), input: item.arguments }
      ];
    case "webSearch": {
      const url = webPageUrl(item);
      return [
        url ? { type: "tool_call", id: item.id, name: "web_fetch", input: { url } } : {
          type: "tool_call",
          id: item.id,
          name: "web_search",
          input: { query: webSearchQuery(item) }
        }
      ];
    }
    case "collabAgentToolCall":
      return [
        {
          type: "subagent",
          phase: "started",
          agentId: item.id,
          name: item.tool,
          detail: item.prompt ?? void 0
        }
      ];
    default:
      return [];
  }
}
function itemCompleted(item) {
  switch (item.type) {
    case "commandExecution":
      return [
        withDuration(
          {
            type: "tool_result",
            id: item.id,
            output: item.aggregatedOutput ?? "",
            isError: item.exitCode !== null && item.exitCode !== 0
          },
          item.durationMs
        )
      ];
    case "fileChange":
      return [
        {
          type: "tool_result",
          id: item.id,
          output: { status: item.status },
          isError: item.status === "failed"
        }
      ];
    case "mcpToolCall":
      return [
        withDuration(
          {
            type: "tool_result",
            id: item.id,
            output: item.result ?? item.error,
            isError: item.error != null
          },
          item.durationMs
        )
      ];
    case "dynamicToolCall":
      return [
        withDuration(
          {
            type: "tool_result",
            id: item.id,
            output: dynamicToolOutput(item.contentItems),
            isError: item.success === false
          },
          item.durationMs
        )
      ];
    case "webSearch": {
      const url = webPageUrl(item);
      return [
        {
          type: "tool_result",
          id: item.id,
          output: url ? { url } : { query: webSearchQuery(item), queries: webSearchQueries(item) },
          isError: false
        }
      ];
    }
    case "plan":
      return [{ type: "plan", entries: [{ content: item.text }] }];
    case "collabAgentToolCall":
      return [{ type: "subagent", phase: "completed", agentId: item.id, name: item.tool }];
    // agentMessage and reasoning are streamed via deltas; nothing to add here.
    default:
      return [];
  }
}
function mapTurnPlanStatus(status) {
  return status === "inProgress" ? "in_progress" : status;
}
var NOTIFICATION_DISPOSITION = {
  // Mapped to RockyEvents (or intentionally empty).
  "item/agentMessage/delta": "event",
  "item/reasoning/textDelta": "event",
  "item/reasoning/summaryTextDelta": "event",
  "item/reasoning/summaryPartAdded": "event",
  "item/started": "event",
  "item/completed": "event",
  "item/fileChange/patchUpdated": "event",
  "turn/plan/updated": "event",
  "thread/tokenUsage/updated": "event",
  "turn/completed": "event",
  "thread/compacted": "event",
  "turn/started": "event",
  error: "event",
  // Live streaming + warnings promoted to first-class events (Wave 3).
  "item/commandExecution/outputDelta": "event",
  "turn/diff/updated": "event",
  warning: "event",
  guardianWarning: "event",
  deprecationNotice: "event",
  configWarning: "event",
  "model/rerouted": "event",
  // Carried as `raw` (nothing lost).
  "account/login/completed": "raw",
  "account/rateLimits/updated": "raw",
  "account/updated": "raw",
  "app/list/updated": "raw",
  "command/exec/outputDelta": "raw",
  "externalAgentConfig/import/completed": "raw",
  "externalAgentConfig/import/progress": "raw",
  "fs/changed": "raw",
  "fuzzyFileSearch/sessionCompleted": "raw",
  "fuzzyFileSearch/sessionUpdated": "raw",
  "hook/completed": "raw",
  "hook/started": "raw",
  "item/autoApprovalReview/completed": "raw",
  "item/autoApprovalReview/started": "raw",
  "item/commandExecution/terminalInteraction": "raw",
  "item/fileChange/outputDelta": "raw",
  "item/mcpToolCall/progress": "raw",
  "item/plan/delta": "raw",
  "mcpServer/oauthLogin/completed": "raw",
  "mcpServer/startupStatus/updated": "raw",
  "model/safetyBuffering/updated": "raw",
  "model/verification": "raw",
  "process/exited": "raw",
  "process/outputDelta": "raw",
  "rawResponseItem/completed": "raw",
  "remoteControl/status/changed": "raw",
  "serverRequest/resolved": "raw",
  "skills/changed": "raw",
  "thread/archived": "raw",
  "thread/closed": "raw",
  "thread/deleted": "raw",
  "thread/goal/cleared": "raw",
  "thread/goal/updated": "raw",
  "thread/name/updated": "raw",
  "thread/realtime/closed": "raw",
  "thread/realtime/error": "raw",
  "thread/realtime/itemAdded": "raw",
  "thread/realtime/outputAudio/delta": "raw",
  "thread/realtime/sdp": "raw",
  "thread/realtime/started": "raw",
  "thread/realtime/transcript/delta": "raw",
  "thread/realtime/transcript/done": "raw",
  "thread/settings/updated": "raw",
  "thread/started": "raw",
  "thread/status/changed": "raw",
  "thread/unarchived": "raw",
  "turn/moderationMetadata": "raw",
  "windows/worldWritableWarning": "raw",
  "windowsSandbox/setupCompleted": "raw"
};
function rawNotification(method, params) {
  return [{ type: "raw", provider: "codex", data: { method, params } }];
}
function codexErrorCode(error) {
  const info = error.codexErrorInfo;
  if (info == null) return void 0;
  return typeof info === "string" ? info : Object.keys(info)[0];
}
function normalizeCodexNotification(method, params) {
  const notif = { method, params };
  switch (notif.method) {
    case "item/agentMessage/delta":
      return [{ type: "text_delta", text: notif.params.delta }];
    case "item/reasoning/textDelta":
      return [{ type: "thinking_delta", text: notif.params.delta }];
    // Reasoning SUMMARY deltas render as thinking too; a new summary part is a
    // paragraph break in the same stream.
    case "item/reasoning/summaryTextDelta":
      return [{ type: "thinking_delta", text: notif.params.delta }];
    case "item/reasoning/summaryPartAdded":
      return [{ type: "thinking_delta", text: "\n\n" }];
    // Live turn-plan checklist → a `todo`. `turnId` lets the store keep ONE live
    // todo block per turn even when interleaved with tool activity.
    case "turn/plan/updated":
      return [
        {
          type: "todo",
          turnId: notif.params.turnId,
          items: notif.params.plan.map((step) => ({
            content: step.step,
            status: mapTurnPlanStatus(step.status)
          }))
        }
      ];
    // Live apply_patch diff: re-emit the tool_call with the same item id so the
    // store overwrites the existing apply_patch block's input (same shape as the
    // `item/started` fileChange mapping).
    case "item/fileChange/patchUpdated":
      return [
        {
          type: "tool_call",
          id: notif.params.itemId,
          name: "apply_patch",
          input: { changes: notif.params.changes }
        }
      ];
    // Live terminal output for a running command → streamed onto its tool call.
    case "item/commandExecution/outputDelta":
      return [{ type: "tool_output_delta", id: notif.params.itemId, delta: notif.params.delta }];
    // Cumulative turn diff → a live "changes" view. `turnId` keys the store's
    // single live diff block per turn (the diff is cumulative, so each supersedes).
    case "turn/diff/updated":
      return [{ type: "turn_diff", turnId: notif.params.turnId, diff: notif.params.diff }];
    // Non-blocking warnings (distinct from errors so they render, not drop).
    case "warning":
      return [{ type: "warning", message: notif.params.message, kind: "general" }];
    case "guardianWarning":
      return [{ type: "warning", message: notif.params.message, kind: "guardian" }];
    case "deprecationNotice": {
      const { summary, details } = notif.params;
      return [
        {
          type: "warning",
          message: details ? `${summary}

${details}` : summary,
          kind: "deprecation"
        }
      ];
    }
    case "configWarning": {
      const { summary, details, path } = notif.params;
      const message = [summary, details, path ? `(${path})` : ""].filter(Boolean).join("\n");
      return [{ type: "warning", message, kind: "config" }];
    }
    case "model/rerouted":
      return [
        {
          type: "warning",
          message: `Model switched from ${notif.params.fromModel} to ${notif.params.toModel}.`,
          kind: "general"
        }
      ];
    case "item/started":
      return itemStarted(params.item);
    case "item/completed":
      return itemCompleted(params.item);
    case "thread/tokenUsage/updated":
      return tokenUsageEvents(notif.params);
    case "turn/completed": {
      const status = notif.params.turn.status;
      const subtype = status === "completed" ? "success" : status === "failed" ? "error" : "interrupted";
      return [
        {
          type: "result",
          subtype,
          durationMs: notif.params.turn.durationMs ?? void 0,
          isError: subtype === "error"
        }
      ];
    }
    case "thread/compacted":
      return [{ type: "compact_boundary" }];
    case "error": {
      const { error, willRetry } = notif.params;
      const code = codexErrorCode(error);
      return [
        {
          type: "error",
          message: error.message || "Unknown Codex error",
          retryable: willRetry,
          ...code ? { code } : {}
        }
      ];
    }
    case "turn/started":
      return [];
    default:
      return rawNotification(method, params);
  }
}

// src/capabilities.ts
var REALTIME_NOTIFICATIONS = Object.keys(NOTIFICATION_DISPOSITION).filter(
  (method) => method.startsWith("thread/realtime/")
);
function buildInitializeCapabilities() {
  return {
    experimentalApi: false,
    requestAttestation: false,
    mcpServerOpenaiFormElicitation: false,
    optOutNotificationMethods: [...REALTIME_NOTIFICATIONS]
  };
}

// src/options.ts
function mapPermissionMode(mode) {
  switch (mode) {
    case "plan":
      return { approvalPolicy: "untrusted", sandbox: "read-only" };
    case "acceptEdits":
      return { approvalPolicy: "on-failure", sandbox: "workspace-write" };
    case "bypassPermissions":
      return { approvalPolicy: "never", sandbox: "danger-full-access" };
    case "default":
    default:
      return { approvalPolicy: "on-request", sandbox: "workspace-write" };
  }
}
function buildThreadStartParams(opts) {
  const { approvalPolicy, sandbox } = mapPermissionMode(opts.permissionMode);
  const developerInstructions = developerInstructionsFrom(opts.systemPrompt);
  return {
    model: opts.model ?? null,
    cwd: opts.cwd ?? null,
    approvalPolicy,
    sandbox,
    ...developerInstructions ? { developerInstructions } : {}
  };
}
function developerInstructionsFrom(systemPrompt) {
  if (!systemPrompt) return void 0;
  const text = typeof systemPrompt === "string" ? systemPrompt : systemPrompt.append;
  return text.trim() ? text : void 0;
}

// src/session.ts
var CLIENT_INFO2 = { name: "rocky-proxy", title: null, version: "0.1.0" };
function isNoRolloutError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /no rollout found/i.test(message);
}
var CodexSession = class _CodexSession {
  constructor(client, handler) {
    this.client = client;
    this.handler = handler;
  }
  client;
  handler;
  provider = "codex";
  threadId;
  currentTurnId;
  latestUsage;
  modelOverride;
  effortOverride;
  approvalOverride;
  output = new AsyncQueue();
  /** Spawn the app-server, initialize, and start (or resume) a thread. */
  static async start(options, handler = denyAll) {
    const client = new CodexRpcClient("codex", ["app-server"], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env
    });
    const session = new _CodexSession(client, handler);
    await session.init(options);
    return session;
  }
  async init(options) {
    this.effortOverride = options.effort;
    this.modelOverride = options.model;
    this.client.onNotification((method, params) => this.onNotification(method, params));
    this.client.onServerRequest(
      (method, params) => handleCodexServerRequest(method, params, this.handler)
    );
    await this.client.request("initialize", {
      clientInfo: CLIENT_INFO2,
      capabilities: buildInitializeCapabilities()
    });
    this.client.notify("initialized");
    const resumeThreadId = options.forkFrom ? (await this.client.call("thread/fork", { threadId: options.forkFrom })).thread.id : options.resume;
    const developerInstructions = developerInstructionsFrom(options.systemPrompt);
    const freshStart = () => this.client.request("thread/start", buildThreadStartParams(options));
    let start;
    if (resumeThreadId) {
      try {
        start = await this.client.request("thread/resume", {
          threadId: resumeThreadId,
          ...developerInstructions ? { developerInstructions } : {}
        });
      } catch (error) {
        if (!isNoRolloutError(error)) throw error;
        start = await freshStart();
      }
    } else {
      start = await freshStart();
    }
    this.threadId = start.thread.id;
    this.output.push({
      type: "session_init",
      sessionId: start.thread.id,
      // On resume, `thread/resume` restores the thread's original model, but
      // turns already honour `modelOverride` (seeded from options.model). Report
      // the override so the reported model matches what turns actually run.
      model: this.modelOverride ?? start.model,
      cwd: start.cwd
    });
  }
  get id() {
    return this.threadId;
  }
  get events() {
    return this.output;
  }
  onNotification(method, params) {
    const turnId = params?.turnId;
    if (typeof turnId === "string") this.currentTurnId = turnId;
    for (const event of normalizeCodexNotification(method, params)) {
      if (event.type === "usage") this.latestUsage = event.usage;
      this.output.push(event);
    }
    if (method === "turn/completed") {
      const completedId = params?.turn?.id;
      if (typeof completedId === "string" && completedId === this.currentTurnId) {
        this.currentTurnId = void 0;
      }
    }
  }
  send(input) {
    if (!this.threadId) throw new Error("Codex session not initialized");
    const msg = toMessageInput(input);
    const { input: turnInput, imageErrors, skippedDocs } = buildCodexInput(msg);
    this.emitAttachmentIssues(imageErrors, skippedDocs);
    const params = {
      threadId: this.threadId,
      input: turnInput,
      ...this.modelOverride ? { model: this.modelOverride } : {},
      ...this.effortOverride ? { effort: this.effortOverride } : {},
      // Only the approval policy is overridable per-turn as a plain string.
      // The sandbox is a tagged-enum set at thread start, not a turn override.
      ...this.approvalOverride ? { approvalPolicy: this.approvalOverride.approvalPolicy } : {}
    };
    this.client.request("turn/start", params).then((res) => {
      if (res?.turnId) this.currentTurnId = res.turnId;
    }).catch((error) => {
      this.output.push({
        type: "error",
        message: error instanceof Error ? error.message : String(error)
      });
    });
  }
  /**
   * Surface non-fatal attachment issues (documents with no inlineable text,
   * images that failed to stage) as user-visible, session-alive errors. Shared by
   * {@link send} and {@link steer} so both paths give the same feedback.
   */
  emitAttachmentIssues(imageErrors, skippedDocs) {
    if (skippedDocs > 0) {
      this.output.push({
        type: "error",
        message: `Codex could not inline ${skippedDocs} document(s) with no extractable text.`,
        fatal: false
      });
    }
    if (imageErrors.length > 0) {
      this.output.push({
        type: "error",
        message: `Codex could not attach ${imageErrors.length} image(s): ${imageErrors.join(", ")}.`,
        fatal: false
      });
    }
  }
  async steer(input) {
    if (this.threadId && this.currentTurnId) {
      const msg = toMessageInput(input);
      const { input: turnInput, imageErrors, skippedDocs } = buildCodexInput(msg);
      try {
        const res = await this.client.call("turn/steer", {
          threadId: this.threadId,
          input: turnInput,
          expectedTurnId: this.currentTurnId
        });
        if (res?.turnId) this.currentTurnId = res.turnId;
        this.emitAttachmentIssues(imageErrors, skippedDocs);
        return;
      } catch {
      }
    }
    this.send(input);
  }
  async fork() {
    if (!this.threadId) throw new Error("Codex session not initialized");
    const res = await this.client.call("thread/fork", { threadId: this.threadId });
    return { threadId: res.thread.id };
  }
  async rollback(numTurns) {
    if (!this.threadId) throw new Error("Codex session not initialized");
    await this.client.call("thread/rollback", { threadId: this.threadId, numTurns });
  }
  async compact() {
    if (!this.threadId) throw new Error("Codex session not initialized");
    await this.client.call("thread/compact/start", { threadId: this.threadId });
  }
  async interrupt() {
    if (!this.threadId || !this.currentTurnId) return;
    try {
      await this.client.request("turn/interrupt", {
        threadId: this.threadId,
        turnId: this.currentTurnId
      });
    } catch {
    }
  }
  async setModel(model) {
    this.modelOverride = model;
  }
  async setEffort(effort) {
    this.effortOverride = effort;
  }
  async setPermissionMode(mode) {
    this.approvalOverride = mapPermissionMode(mode);
  }
  async usage() {
    return this.latestUsage;
  }
  async account() {
    try {
      const res = await this.client.request("account/read");
      const account = res.account;
      if (!account) return void 0;
      if (account.type === "chatgpt") {
        return { email: account.email, subscriptionType: account.planType, backend: "chatgpt" };
      }
      return { backend: account.type };
    } catch {
      return void 0;
    }
  }
  async listModels() {
    const res = await this.client.request("model/list", {
      includeHidden: false
    });
    return (res.data ?? []).filter((model) => !model.hidden).map((model) => ({
      id: model.id,
      displayName: model.displayName || model.id,
      description: model.description || void 0,
      reasoningEfforts: model.supportedReasoningEfforts?.map(
        (option) => option.reasoningEffort
      ),
      defaultReasoningEffort: model.defaultReasoningEffort,
      isDefault: model.isDefault
    }));
  }
  async close() {
    this.client.close();
    this.output.close();
  }
};

// src/provider.ts
var run = promisify(execFile);
var CodexProvider = class {
  id = "codex";
  auth = new CodexAuthController();
  capabilities() {
    return {
      streamingDeltas: true,
      mcp: true,
      skills: false,
      // Native `skill` UserInput delivery is not yet live-verified; skills ride as
      // injected text until then (flip to true once the Codex native path is proven).
      nativeSkills: false,
      subagents: true,
      cost: false,
      // Native `thread/fork` produces a new session with the source thread's real
      // history (see CodexSession.fork), so a "Fork" action is genuinely supported.
      fork: true,
      loginMethods: ["deviceCode", "browser", "apiKey"],
      rateLimits: true,
      reasoningEffort: true,
      contextBreakdown: false,
      // Codex MCP servers are configured via ~/.codex/config.toml; the
      // app-server protocol exposes no live RPC for adding/removing them.
      mcpRuntime: false,
      // Codex app-server accepts images as `localImage`/`image` UserInput items
      // (verified against codex-cli 0.142.5 + a live round-trip on gpt-5.4-mini);
      // the adapter stages images to disk and sends `localImage`.
      imageInput: true,
      // Native thread ops: thread/fork (real-history fork), thread/rollback (rewind),
      // thread/compact/start (manual compaction). See CodexSession.
      nativeFork: true,
      // thread/fork is an app-server RPC over a cwd-independent, symlinked thread
      // store, so a fork can land in a different worktree and still resume.
      nativeForkCwdScoped: false,
      rollback: true,
      compact: true
    };
  }
  async isAvailable() {
    try {
      await run("codex", ["--version"], { timeout: 15e3 });
      return true;
    } catch {
      return false;
    }
  }
  createSession(options, handlers = {}) {
    return CodexSession.start(options, handlers.onPermission ?? denyAll2);
  }
};

// src/client/codex-client.ts
var CLIENT_INFO3 = { name: "rocky-proxy", title: null, version: "0.1.0" };
var CodexClient = class _CodexClient {
  constructor(rpc) {
    this.rpc = rpc;
  }
  rpc;
  static async start(options = {}) {
    const rpc = new CodexRpcClient("codex", ["app-server"], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env
    });
    await rpc.request("initialize", {
      clientInfo: CLIENT_INFO3,
      capabilities: buildInitializeCapabilities()
    });
    rpc.notify("initialized");
    return new _CodexClient(rpc);
  }
  /**
   * Invoke ANY client→server method with typed params and a typed response.
   * This is the universal, always-complete entry point — a Codex version bump
   * that adds a method makes it immediately callable here (typed) after a regen.
   */
  call(method, params) {
    return this.rpc.call(method, params);
  }
  close() {
    this.rpc.close();
  }
  // ── Ergonomic domain groups (thin wrappers over `call`) ─────────────────────
  // Not exhaustive — `call('<method>', params)` covers the full 90-method surface.
  /** Thread lifecycle + history (non-turn-scoped). */
  thread = {
    list: (p) => this.call("thread/list", p),
    read: (p) => this.call("thread/read", p),
    fork: (p) => this.call("thread/fork", p),
    rollback: (p) => this.call("thread/rollback", p),
    compactStart: (p) => this.call("thread/compact/start", p),
    archive: (p) => this.call("thread/archive", p),
    unarchive: (p) => this.call("thread/unarchive", p),
    delete: (p) => this.call("thread/delete", p),
    setName: (p) => this.call("thread/name/set", p)
  };
  /** Jailed filesystem service. */
  fs = {
    readFile: (p) => this.call("fs/readFile", p),
    writeFile: (p) => this.call("fs/writeFile", p),
    readDirectory: (p) => this.call("fs/readDirectory", p),
    getMetadata: (p) => this.call("fs/getMetadata", p),
    createDirectory: (p) => this.call("fs/createDirectory", p),
    remove: (p) => this.call("fs/remove", p),
    copy: (p) => this.call("fs/copy", p)
  };
  /** Standalone PTY exec surface (distinct from agent tool calls). */
  command = {
    exec: (p) => this.call("command/exec", p),
    write: (p) => this.call("command/exec/write", p),
    terminate: (p) => this.call("command/exec/terminate", p),
    resize: (p) => this.call("command/exec/resize", p)
  };
  /** MCP server management. */
  mcp = {
    statusList: (p) => this.call("mcpServerStatus/list", p),
    toolCall: (p) => this.call("mcpServer/tool/call", p),
    resourceRead: (p) => this.call("mcpServer/resource/read", p),
    oauthLogin: (p) => this.call("mcpServer/oauth/login", p)
  };
  /** Config + experimental features + permission profiles. */
  config = {
    read: (p) => this.call("config/read", p),
    valueWrite: (p) => this.call("config/value/write", p),
    batchWrite: (p) => this.call("config/batchWrite", p),
    experimentalFeatureList: (p) => this.call("experimentalFeature/list", p),
    permissionProfileList: (p) => this.call("permissionProfile/list", p)
  };
  /** Account, usage, rate limits (complements CodexAuthController). */
  account = {
    read: (p) => this.call("account/read", p),
    usageRead: () => this.call("account/usage/read", void 0),
    rateLimitsRead: () => this.call("account/rateLimits/read", void 0),
    workspaceMessagesRead: () => this.call("account/workspaceMessages/read", void 0)
  };
  /** Models + provider capabilities. */
  model = {
    list: (p) => this.call("model/list", p),
    providerCapabilitiesRead: (p) => this.call("modelProvider/capabilities/read", p)
  };
  /** Skills, hooks, marketplace, plugins. */
  skills = {
    list: (p) => this.call("skills/list", p),
    configWrite: (p) => this.call("skills/config/write", p),
    hooksList: (p) => this.call("hooks/list", p)
  };
  marketplace = {
    add: (p) => this.call("marketplace/add", p),
    remove: (p) => this.call("marketplace/remove", p),
    upgrade: (p) => this.call("marketplace/upgrade", p),
    pluginList: (p) => this.call("plugin/list", p),
    appList: (p) => this.call("app/list", p)
  };
  /** Everything else Rocky uses ad hoc. */
  misc = {
    fuzzyFileSearch: (p) => this.call("fuzzyFileSearch", p),
    gitDiffToRemote: (p) => this.call("gitDiffToRemote", p),
    getConversationSummary: (p) => this.call("getConversationSummary", p),
    getAuthStatus: (p) => this.call("getAuthStatus", p),
    feedbackUpload: (p) => this.call("feedback/upload", p)
  };
};
export {
  CodexAuthController,
  CodexClient,
  CodexProvider,
  CodexRpcClient,
  CodexSession,
  NOTIFICATION_DISPOSITION,
  buildThreadStartParams,
  handleCodexServerRequest,
  mapPermissionMode,
  normalizeCodexNotification
};
//# sourceMappingURL=index.js.map