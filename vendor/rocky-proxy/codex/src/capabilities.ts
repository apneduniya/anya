import { NOTIFICATION_DISPOSITION } from './normalize.js';
import type { InitializeCapabilities } from './protocol/index.js';

/**
 * Realtime (WebRTC voice) notifications. Rocky has no voice UX, so we suppress
 * the whole family at `initialize` rather than carry them as dead passthrough.
 *
 * Derived from {@link NOTIFICATION_DISPOSITION} (the compile-time-exhaustive
 * record of every server notification) by prefix, rather than a second
 * hand-maintained list — so a Codex regen that adds/renames a `thread/realtime/*`
 * method updates this opt-out automatically instead of silently drifting.
 */
const REALTIME_NOTIFICATIONS = Object.keys(NOTIFICATION_DISPOSITION).filter((method) =>
  method.startsWith('thread/realtime/')
);

/**
 * The client capability posture declared at `initialize` (previously we sent
 * `capabilities: null`). Conservative by design — this is the scope lever
 * ("Fact B" in the plan) that keeps "complete coverage" from meaning "wire up
 * WebRTC voice + attestation":
 *
 * - `experimentalApi: false` — do not opt into experimental methods/fields.
 * - `requestAttestation: false` — the server will not send `attestation/generate`
 *   (we cannot mint attestation tokens).
 * - `mcpServerOpenaiFormElicitation: false` — do not invite OpenAI extended-form
 *   elicitations; standard MCP form/url elicitations are still handled.
 * - opt out of the realtime notification stream we have no UX for.
 */
export function buildInitializeCapabilities(): InitializeCapabilities {
  return {
    experimentalApi: false,
    requestAttestation: false,
    mcpServerOpenaiFormElicitation: false,
    optOutNotificationMethods: [...REALTIME_NOTIFICATIONS],
  };
}
