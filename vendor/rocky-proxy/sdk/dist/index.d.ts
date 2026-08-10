import * as _rocky_proxy_core from '@rocky-proxy/core';
import { AgentProvider, ProviderId, AuthController, ProviderSnapshot, SessionOptions, SessionHandlers, AgentSession } from '@rocky-proxy/core';
export * from '@rocky-proxy/core';
export { ClaudeProvider } from '@rocky-proxy/claude';
export { ClaudeCliProvider } from '@rocky-proxy/claude-cli';
export { CodexProvider } from '@rocky-proxy/codex';

/**
 * The unified entry point. Holds a registry of {@link AgentProvider}s and
 * exposes one API to authenticate, inspect, and run sessions across registered providers.
 *
 * New backends are added with {@link register} without changing callers
 * (open/closed): the facade only depends on the {@link AgentProvider} contract.
 */
declare class RockyProxy {
    private readonly providers;
    constructor(providers?: AgentProvider[]);
    register(provider: AgentProvider): void;
    listProviders(): ProviderId[];
    /** Get a registered provider, throwing if it is unknown. */
    provider(id: ProviderId): AgentProvider;
    auth(id: ProviderId): AuthController;
    capabilities(id: ProviderId): _rocky_proxy_core.ProviderCapabilities;
    isAvailable(id: ProviderId): Promise<boolean>;
    describeProvider(id: ProviderId): Promise<ProviderSnapshot>;
    describeProviders(): Promise<ProviderSnapshot[]>;
    createSession(id: ProviderId, options?: SessionOptions, handlers?: SessionHandlers): Promise<AgentSession>;
}

export { RockyProxy };
