import type { ReasoningEffort } from './options.js';

/**
 * A provider-agnostic description of one selectable model, normalized from each
 * backend's native listing (Codex `model/list`, the Claude Agent SDK's
 * `supportedModels()`, the Claude CLI `initialize` handshake, …).
 *
 * This is the "evergreen" alternative to a hardcoded model catalog: the ids and
 * descriptions come from the live backend, so they never drift out of date.
 */
export interface ModelDescriptor {
  /** The id to pass back as {@link SessionOptions.model}. */
  id: string;
  /** Human-readable name for the picker. */
  displayName: string;
  /** Short capability blurb, when the backend provides one. */
  description?: string;
  /** Reasoning-effort levels this model accepts (Codex). Empty/undefined ⇒ none. */
  reasoningEfforts?: ReasoningEffort[];
  /** The effort the backend would default to (Codex). */
  defaultReasoningEffort?: ReasoningEffort;
  /** Whether the model honours an effort setting at all (Claude). */
  supportsEffort?: boolean;
  /** True for the backend's own default pick — used to seed the initial selection. */
  isDefault?: boolean;
}
