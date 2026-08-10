import {
  type AgentProvider,
  type AgentSession,
  type AuthController,
  RockyError,
  type ProviderId,
  type ProviderSnapshot,
  ProviderUnavailableError,
  type SessionHandlers,
  type SessionOptions,
} from '@rocky-proxy/core';
import { ClaudeProvider } from '@rocky-proxy/claude';
import { ClaudeCliProvider } from '@rocky-proxy/claude-cli';
import { CodexProvider } from '@rocky-proxy/codex';

/**
 * The unified entry point. Holds a registry of {@link AgentProvider}s and
 * exposes one API to authenticate, inspect, and run sessions across registered providers.
 *
 * New backends are added with {@link register} without changing callers
 * (open/closed): the facade only depends on the {@link AgentProvider} contract.
 */
export class RockyProxy {
  private readonly providers = new Map<ProviderId, AgentProvider>();

  constructor(
    providers: AgentProvider[] = [
      new ClaudeProvider(),
      new ClaudeCliProvider(),
      new CodexProvider(),
    ],
  ) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: AgentProvider): void {
    this.providers.set(provider.id, provider);
  }

  listProviders(): ProviderId[] {
    return [...this.providers.keys()];
  }

  /** Get a registered provider, throwing if it is unknown. */
  provider(id: ProviderId): AgentProvider {
    const provider = this.providers.get(id);
    if (!provider) {
      throw new ProviderUnavailableError(`Unknown provider '${id}'. Registered: ${this.listProviders().join(', ')}`);
    }
    return provider;
  }

  auth(id: ProviderId): AuthController {
    return this.provider(id).auth;
  }

  capabilities(id: ProviderId) {
    return this.provider(id).capabilities();
  }

  isAvailable(id: ProviderId): Promise<boolean> {
    return this.provider(id).isAvailable();
  }

  async describeProvider(id: ProviderId): Promise<ProviderSnapshot> {
    const provider = this.provider(id);
    const [available, auth, rateLimits] = await Promise.all([
      provider.isAvailable(),
      provider.auth.status(),
      provider.auth.rateLimits(),
    ]);
    return {
      id,
      available,
      sessionSupported: provider.sessionSupported ?? true,
      capabilities: provider.capabilities(),
      auth,
      ...(rateLimits ? { rateLimits } : {}),
    };
  }

  async describeProviders(): Promise<ProviderSnapshot[]> {
    return Promise.all(this.listProviders().map((id) => this.describeProvider(id)));
  }

  createSession(
    id: ProviderId,
    options: SessionOptions = {},
    handlers?: SessionHandlers,
  ): Promise<AgentSession> {
    const provider = this.provider(id);
    if (provider.sessionSupported === false) {
      throw new RockyError(`Provider '${id}' does not support live sessions yet.`, 'session_unsupported');
    }
    return provider.createSession(options, handlers);
  }
}
