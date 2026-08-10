import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Reads the .default file from the claude-profiles data directory and returns
 * the active profile's config directory path.
 *
 * claude-profiles (https://github.com/alimoeeny/claude-profiles) wraps the
 * `claude` command in a shell function that sets CLAUDE_CONFIG_DIR before
 * calling the real binary. Node.js spawn() bypasses shell functions entirely,
 * so we replicate that logic here.
 *
 * Profiles live at:
 *   ${XDG_DATA_HOME:-~/.local/share}/claude-profiles/<name>/
 * The active profile name is stored in .default next to them.
 *
 * .default is only the *fallback* the wrapper consults when no profile is
 * active — it is NOT the active profile. See {@link resolveClaudeConfigDir}.
 */
function readActiveProfileDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dataHome = env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share');
  const defaultFile = join(dataHome, 'claude-profiles', '.default');
  if (!existsSync(defaultFile)) return undefined;

  const profileName = readFileSync(defaultFile, 'utf8').trim();
  if (!profileName) return undefined;

  const profileDir = join(dataHome, 'claude-profiles', profileName);
  return existsSync(profileDir) ? profileDir : undefined;
}

/**
 * Resolves the CLAUDE_CONFIG_DIR that should be passed when spawning claude.
 *
 * This mirrors the precedence in claude-profile.sh's `claude()` wrapper, which
 * only consults .default when CLAUDE_CONFIG_DIR is unset:
 *
 *   claude() { if [ -z "$CLAUDE_CONFIG_DIR" ]; then <read .default>; fi; ... }
 *
 * Priority:
 * 1. process.env.CLAUDE_CONFIG_DIR — the *active* profile, set by
 *    `claude-profile use <name>` for the current shell/session. This is what
 *    "currently using" means and it wins, exactly as the wrapper honors it.
 * 2. The .default profile — the fallback used only when no profile is active.
 *
 * A server launched from a shell with a profile active is therefore pinned to
 * that profile for its lifetime (correct: `use` is per-session). To run the
 * proxy under a different profile, launch it from a shell where that profile is
 * active, or with CLAUDE_CONFIG_DIR unset to inherit .default.
 */
export function resolveClaudeConfigDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CLAUDE_CONFIG_DIR ?? readActiveProfileDir(env);
}

/**
 * Returns a merged env object with CLAUDE_CONFIG_DIR set to the resolved
 * claude-profiles profile. Merges `extra` on top of `base` (defaults to
 * process.env); when neither provides CLAUDE_CONFIG_DIR, injects the .default
 * profile so spawn()'d processes (which bypass the shell wrapper) still get one.
 *
 * If `extra` or `base` already carry an active CLAUDE_CONFIG_DIR, it is
 * preserved (see {@link resolveClaudeConfigDir} for precedence).
 * Safe to call when claude-profiles is not installed.
 */
export function withClaudeProfile(
  extra?: NodeJS.ProcessEnv,
  base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = extra ? { ...base, ...extra } : { ...base };
  if (!extra?.CLAUDE_CONFIG_DIR) {
    const configDir = resolveClaudeConfigDir(base);
    if (configDir) merged.CLAUDE_CONFIG_DIR = configDir;
  }
  return merged;
}
