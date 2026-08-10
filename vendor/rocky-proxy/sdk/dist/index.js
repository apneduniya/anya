// src/rocky-proxy.ts
import {
  RockyError,
  ProviderUnavailableError
} from "@rocky-proxy/core";
import { ClaudeProvider } from "@rocky-proxy/claude";
import { ClaudeCliProvider } from "@rocky-proxy/claude-cli";
import { CodexProvider } from "@rocky-proxy/codex";
var RockyProxy = class {
  providers = /* @__PURE__ */ new Map();
  constructor(providers = [
    new ClaudeProvider(),
    new ClaudeCliProvider(),
    new CodexProvider()
  ]) {
    for (const provider of providers) this.register(provider);
  }
  register(provider) {
    this.providers.set(provider.id, provider);
  }
  listProviders() {
    return [...this.providers.keys()];
  }
  /** Get a registered provider, throwing if it is unknown. */
  provider(id) {
    const provider = this.providers.get(id);
    if (!provider) {
      throw new ProviderUnavailableError(`Unknown provider '${id}'. Registered: ${this.listProviders().join(", ")}`);
    }
    return provider;
  }
  auth(id) {
    return this.provider(id).auth;
  }
  capabilities(id) {
    return this.provider(id).capabilities();
  }
  isAvailable(id) {
    return this.provider(id).isAvailable();
  }
  async describeProvider(id) {
    const provider = this.provider(id);
    const [available, auth, rateLimits] = await Promise.all([
      provider.isAvailable(),
      provider.auth.status(),
      provider.auth.rateLimits()
    ]);
    return {
      id,
      available,
      sessionSupported: provider.sessionSupported ?? true,
      capabilities: provider.capabilities(),
      auth,
      ...rateLimits ? { rateLimits } : {}
    };
  }
  async describeProviders() {
    return Promise.all(this.listProviders().map((id) => this.describeProvider(id)));
  }
  createSession(id, options = {}, handlers) {
    const provider = this.provider(id);
    if (provider.sessionSupported === false) {
      throw new RockyError(`Provider '${id}' does not support live sessions yet.`, "session_unsupported");
    }
    return provider.createSession(options, handlers);
  }
};

// src/index.ts
import { ClaudeProvider as ClaudeProvider2 } from "@rocky-proxy/claude";
import { ClaudeCliProvider as ClaudeCliProvider2 } from "@rocky-proxy/claude-cli";
import { CodexProvider as CodexProvider2 } from "@rocky-proxy/codex";
export * from "@rocky-proxy/core";
export {
  ClaudeCliProvider2 as ClaudeCliProvider,
  ClaudeProvider2 as ClaudeProvider,
  CodexProvider2 as CodexProvider,
  RockyProxy
};
//# sourceMappingURL=index.js.map