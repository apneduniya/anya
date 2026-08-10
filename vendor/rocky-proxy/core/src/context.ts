/**
 * Live context-window occupancy — "how full is the current conversation's
 * context window right now", the signal Claude Code's `/context` and Codex's
 * footer surface. Distinct from {@link Usage}, which is cumulative token/cost
 * accounting: occupancy is the size of the *most recent request's input*
 * (everything currently in the window) measured against the model's window.
 */
export interface ContextWindow {
  /** Tokens currently occupying the window (the latest request's input side). */
  usedTokens: number;
  /** Total window size in tokens. Provider-reported when available, else a default. */
  maxTokens: number;
  /** `usedTokens / maxTokens` as a 0..100 percentage. */
  usedPercent: number;
}

/** Standard Claude window; also a safe floor for models that don't report one. */
const DEFAULT_WINDOW = 200_000;

/** Model id → window size, used only when the provider doesn't report a window. */
const WINDOW_TABLE: Array<[RegExp, number]> = [
  // Codex / GPT-5-class models default to a larger window than Claude's 200k.
  [/gpt-?5|codex|o3|o4-mini/i, 272_000],
];

/**
 * Resolve a model's context-window size from its id. Codex reports its real
 * window over the wire (so this is just a fallback there); Claude's CLI/SDK
 * don't, so Claude models fall through to the 200k default — matching what the
 * reference wrappers (claudito, AionUi) hardcode.
 */
export function modelContextWindow(model?: string, fallback = DEFAULT_WINDOW): number {
  if (model) {
    for (const [re, size] of WINDOW_TABLE) {
      if (re.test(model)) return size;
    }
  }
  return fallback;
}

/**
 * Build a {@link ContextWindow} from the tokens currently in the window. Prefers
 * a provider-reported window size; otherwise resolves one from the model id.
 * Returns `undefined` for non-positive token counts so callers can emit
 * unconditionally without guarding.
 */
export function buildContextWindow(
  usedTokens: number,
  opts: { model?: string; reportedWindow?: number | null } = {}
): ContextWindow | undefined {
  if (!Number.isFinite(usedTokens) || usedTokens <= 0) return undefined;
  const maxTokens =
    opts.reportedWindow && opts.reportedWindow > 0
      ? opts.reportedWindow
      : modelContextWindow(opts.model);
  if (!maxTokens || maxTokens <= 0) return undefined;
  return {
    usedTokens,
    maxTokens,
    usedPercent: Math.min(100, Math.round((usedTokens / maxTokens) * 100)),
  };
}
