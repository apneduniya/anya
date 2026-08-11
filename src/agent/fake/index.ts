/**
 * A test double for rocky-proxy's `AgentSession`/`SessionFactory` — the same
 * fake-adapter pattern already used for `DirectorySource`
 * (`src/directory/fake/`) and `WhatsAppTransport`. `turn.ts` and
 * `permissions.ts` are tested entirely against this; nothing in `pnpm test`
 * spawns a real `claude` binary (agent-runtime.md: no binary guaranteed
 * present in CI, no `ANTHROPIC_API_KEY` guaranteed set, and a real call
 * costs money and is non-deterministic).
 */
import type {
  AgentSession,
  PermissionRequest,
  ProviderId,
  RockyEvent,
  SessionHandlers,
  SessionOptions,
} from "@rocky-proxy/sdk";
import type { SessionFactory } from "../rocky/index.js";

export interface FakeSessionScript {
  /** Events yielded from `session.events`, in order, once per `send()` call
   * is not modelled — the whole script plays out on the first iteration,
   * which is sufficient for the single-turn-per-session shape this codebase
   * uses (ADR 0011 §1: one fresh session per turn, never resumed). */
  readonly events: readonly RockyEvent[];
}

export interface FakeSessionRecorder {
  readonly optionsPerSession: SessionOptions[];
  readonly providerIdsRequested: ProviderId[];
  readonly sentInputs: unknown[];
  readonly closed: boolean[];
  /** Every `PermissionRequest` handed to the configured `onPermission`
   * handler, alongside the decision it returned — lets a test assert on the
   * handler's behaviour without re-implementing the session loop. */
  readonly permissionExchanges: Array<{
    request: PermissionRequest;
    decision: Awaited<ReturnType<NonNullable<SessionHandlers["onPermission"]>>>;
  }>;
}

/**
 * `permissionRequests`, if given, are fed to the configured `onPermission`
 * handler (if any) immediately after the session is constructed, before the
 * script's events play — modelling a tool-call permission check happening
 * mid-turn, before its result would appear in the event stream.
 */
export function createFakeRockySession(
  script: FakeSessionScript,
  permissionRequests: readonly PermissionRequest[] = [],
): { factory: SessionFactory; recorder: FakeSessionRecorder } {
  const recorder: FakeSessionRecorder = {
    optionsPerSession: [],
    providerIdsRequested: [],
    sentInputs: [],
    closed: [],
    permissionExchanges: [],
  };

  const factory: SessionFactory = {
    async createSession(
      id: ProviderId,
      options: SessionOptions,
      handlers?: SessionHandlers,
    ): Promise<AgentSession> {
      recorder.providerIdsRequested.push(id);
      recorder.optionsPerSession.push(options);

      if (handlers?.onPermission) {
        for (const request of permissionRequests) {
          const decision = await handlers.onPermission(request);
          recorder.permissionExchanges.push({ request, decision });
        }
      }

      let closed = false;
      const session: AgentSession = {
        id: "fake-session-id",
        provider: id,
        events: (async function* () {
          for (const event of script.events) yield event;
        })(),
        send(input) {
          recorder.sentInputs.push(input);
        },
        async steer(input) {
          recorder.sentInputs.push(input);
        },
        async interrupt() {},
        async setModel() {},
        async setPermissionMode() {},
        async setEffort() {},
        async usage() {
          return undefined;
        },
        async account() {
          return undefined;
        },
        async close() {
          closed = true;
          recorder.closed.push(closed);
        },
      };
      return session;
    },
  };

  return { factory, recorder };
}
