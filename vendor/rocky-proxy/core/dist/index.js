// src/messages.ts
function toMessageInput(input) {
  return typeof input === "string" ? { text: input } : input;
}
function formatDocumentText(att) {
  const header = `[Attached file: ${att.name}]`;
  const body = att.text ?? "";
  const footer = att.truncated ? `

[Content truncated to fit. The complete file is available at: ${att.stagedPath ?? "(workspace)"} \u2014 read it if you need the full document.]` : "";
  return `${header}
${body}${footer}`;
}

// src/context.ts
var DEFAULT_WINDOW = 2e5;
var WINDOW_TABLE = [
  // Codex / GPT-5-class models default to a larger window than Claude's 200k.
  [/gpt-?5|codex|o3|o4-mini/i, 272e3]
];
function modelContextWindow(model, fallback = DEFAULT_WINDOW) {
  if (model) {
    for (const [re, size] of WINDOW_TABLE) {
      if (re.test(model)) return size;
    }
  }
  return fallback;
}
function buildContextWindow(usedTokens, opts = {}) {
  if (!Number.isFinite(usedTokens) || usedTokens <= 0) return void 0;
  const maxTokens = opts.reportedWindow && opts.reportedWindow > 0 ? opts.reportedWindow : modelContextWindow(opts.model);
  if (!maxTokens || maxTokens <= 0) return void 0;
  return {
    usedTokens,
    maxTokens,
    usedPercent: Math.min(100, Math.round(usedTokens / maxTokens * 100))
  };
}

// src/events.ts
function isTransientRockyEvent(event) {
  return event.type === "tool_call_start" || event.type === "tool_input_delta" || event.type === "tool_output_delta";
}

// src/tools.ts
function asRecord(value) {
  return value && typeof value === "object" ? value : void 0;
}
function todoEntries(input) {
  const todos = asRecord(input)?.todos;
  if (!Array.isArray(todos)) return void 0;
  return todos.map((t) => {
    const rec = asRecord(t);
    const content = rec?.content;
    if (typeof content !== "string") return null;
    const status = rec?.status;
    const valid = ["pending", "in_progress", "completed"];
    return {
      content,
      status: valid.includes(status) ? status : void 0
    };
  }).filter((e) => e !== null);
}
function planEntries(plan) {
  const lines = plan.split("\n").map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim()).filter(Boolean);
  return (lines.length ? lines : [plan.trim()]).map((content) => ({ content }));
}
function toolUseToEvent(tool) {
  if (tool.name === "TodoWrite") {
    const items = todoEntries(tool.input);
    if (items) return { type: "todo", items };
  }
  if (tool.name === "ExitPlanMode") {
    const plan = asRecord(tool.input)?.plan;
    if (typeof plan === "string") return { type: "plan", entries: planEntries(plan) };
  }
  return {
    type: "tool_call",
    id: tool.id,
    name: tool.name,
    input: tool.input,
    parentToolUseId: tool.parentToolUseId
  };
}

// src/permissions.ts
var denyAll = () => ({
  behavior: "deny",
  message: "No permission handler configured; denying by default."
});

// src/errors.ts
var RockyError = class extends Error {
  code;
  constructor(message, code, options) {
    super(message, options);
    this.name = "RockyError";
    this.code = code;
  }
};
var ProviderUnavailableError = class extends RockyError {
  constructor(message, options) {
    super(message, "provider_unavailable", options);
    this.name = "ProviderUnavailableError";
  }
};
var NotAuthenticatedError = class extends RockyError {
  constructor(message, options) {
    super(message, "not_authenticated", options);
    this.name = "NotAuthenticatedError";
  }
};
var TransportError = class extends RockyError {
  constructor(message, options) {
    super(message, "transport_error", options);
    this.name = "TransportError";
  }
};

// src/profile.ts
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
function readActiveProfileDir(env = process.env) {
  const dataHome = env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  const defaultFile = join(dataHome, "claude-profiles", ".default");
  if (!existsSync(defaultFile)) return void 0;
  const profileName = readFileSync(defaultFile, "utf8").trim();
  if (!profileName) return void 0;
  const profileDir = join(dataHome, "claude-profiles", profileName);
  return existsSync(profileDir) ? profileDir : void 0;
}
function resolveClaudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ?? readActiveProfileDir(env);
}
function withClaudeProfile(extra, base = process.env) {
  const merged = extra ? { ...base, ...extra } : { ...base };
  if (!extra?.CLAUDE_CONFIG_DIR) {
    const configDir = resolveClaudeConfigDir(base);
    if (configDir) merged.CLAUDE_CONFIG_DIR = configDir;
  }
  return merged;
}

// src/async-queue.ts
var AsyncQueue = class {
  values = [];
  waiters = [];
  closed = false;
  failure;
  push(value) {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value, done: false });
    } else {
      this.values.push(value);
    }
  }
  /** Close the queue. Pending and future iterations end after buffered values drain. */
  close() {
    if (this.closed) return;
    this.closed = true;
    let waiter = this.waiters.shift();
    while (waiter) {
      waiter({ value: void 0, done: true });
      waiter = this.waiters.shift();
    }
  }
  /** Close the queue with an error that rejects the consumer's iteration. */
  fail(error) {
    if (this.closed) return;
    this.failure = error;
    this.closed = true;
    let waiter = this.waiters.shift();
    while (waiter) {
      waiter({ value: void 0, done: true });
      waiter = this.waiters.shift();
    }
  }
  async *[Symbol.asyncIterator]() {
    for (; ; ) {
      if (this.values.length > 0) {
        yield this.values.shift();
        continue;
      }
      if (this.failure !== void 0) {
        throw this.failure;
      }
      if (this.closed) {
        return;
      }
      const result = await new Promise((resolve) => {
        this.waiters.push(resolve);
      });
      if (this.failure !== void 0) {
        throw this.failure;
      }
      if (result.done) {
        return;
      }
      yield result.value;
    }
  }
};
export {
  AsyncQueue,
  NotAuthenticatedError,
  ProviderUnavailableError,
  RockyError,
  TransportError,
  buildContextWindow,
  denyAll,
  formatDocumentText,
  isTransientRockyEvent,
  modelContextWindow,
  resolveClaudeConfigDir,
  toMessageInput,
  toolUseToEvent,
  withClaudeProfile
};
//# sourceMappingURL=index.js.map