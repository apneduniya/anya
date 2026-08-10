import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveClaudeConfigDir, withClaudeProfile } from './profile.js';

/**
 * These tests pin the precedence claude-profile.sh's `claude()` wrapper uses:
 * an ACTIVE profile (CLAUDE_CONFIG_DIR, set by `claude-profile use <name>`)
 * wins; the `.default` file is only the fallback when nothing is active.
 */
describe('claude-profiles resolution', () => {
  let dataHome: string;
  let profilesDir: string;

  /** Create a profile directory under <dataHome>/claude-profiles/<name>. */
  function makeProfile(name: string): string {
    const dir = join(profilesDir, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Write the .default selector file. */
  function setDefault(name: string): void {
    writeFileSync(join(profilesDir, '.default'), `${name}\n`);
  }

  beforeEach(() => {
    dataHome = mkdtempSync(join(tmpdir(), 'rocky-profiles-'));
    profilesDir = join(dataHome, 'claude-profiles');
    mkdirSync(profilesDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(dataHome, { recursive: true, force: true });
  });

  describe('resolveClaudeConfigDir', () => {
    it('falls back to .default when no profile is active', () => {
      const work = makeProfile('work');
      setDefault('work');
      expect(resolveClaudeConfigDir({ XDG_DATA_HOME: dataHome })).toBe(work);
    });

    it('lets the ACTIVE profile (CLAUDE_CONFIG_DIR) win over .default', () => {
      makeProfile('work');
      const buglerock = makeProfile('buglerock');
      setDefault('work'); // default is work...
      // ...but the user ran `claude-profile use buglerock`, so buglerock is
      // active in this shell and must win — matching claude-profile.sh.
      const resolved = resolveClaudeConfigDir({
        XDG_DATA_HOME: dataHome,
        CLAUDE_CONFIG_DIR: buglerock,
      });
      expect(resolved).toBe(buglerock);
      expect(resolved).not.toBe(join(profilesDir, 'work'));
    });

    it('uses CLAUDE_CONFIG_DIR when claude-profiles has no .default', () => {
      // No .default file written.
      const explicit = join(dataHome, 'some-config');
      expect(resolveClaudeConfigDir({ XDG_DATA_HOME: dataHome, CLAUDE_CONFIG_DIR: explicit })).toBe(
        explicit
      );
    });

    it('honors an active CLAUDE_CONFIG_DIR even when .default names a missing profile', () => {
      const active = makeProfile('buglerock');
      setDefault('ghost'); // default profile directory does not exist
      expect(resolveClaudeConfigDir({ XDG_DATA_HOME: dataHome, CLAUDE_CONFIG_DIR: active })).toBe(
        active
      );
    });

    it('returns undefined when nothing is active and .default is empty/whitespace', () => {
      writeFileSync(join(profilesDir, '.default'), '   \n');
      expect(resolveClaudeConfigDir({ XDG_DATA_HOME: dataHome })).toBeUndefined();
    });

    it('returns undefined when neither a profile nor an env var is present', () => {
      expect(resolveClaudeConfigDir({ XDG_DATA_HOME: dataHome })).toBeUndefined();
    });

    it('trims trailing whitespace/newlines from the .default profile name', () => {
      const work = makeProfile('work');
      writeFileSync(join(profilesDir, '.default'), 'work\n');
      expect(resolveClaudeConfigDir({ XDG_DATA_HOME: dataHome })).toBe(work);
    });
  });

  describe('withClaudeProfile', () => {
    it('preserves the active CLAUDE_CONFIG_DIR from base over .default', () => {
      makeProfile('work');
      const buglerock = makeProfile('buglerock');
      setDefault('work');
      const env = withClaudeProfile(undefined, {
        XDG_DATA_HOME: dataHome,
        CLAUDE_CONFIG_DIR: buglerock,
      });
      expect(env.CLAUDE_CONFIG_DIR).toBe(buglerock);
    });

    it('injects .default when neither base nor extra carry an active profile', () => {
      const work = makeProfile('work');
      setDefault('work');
      const env = withClaudeProfile(undefined, { XDG_DATA_HOME: dataHome });
      expect(env.CLAUDE_CONFIG_DIR).toBe(work);
    });

    it('preserves an explicitly-provided CLAUDE_CONFIG_DIR in extra', () => {
      makeProfile('work');
      setDefault('work');
      const pinned = join(dataHome, 'pinned');
      const env = withClaudeProfile(
        { CLAUDE_CONFIG_DIR: pinned },
        { XDG_DATA_HOME: dataHome, CLAUDE_CONFIG_DIR: makeProfile('buglerock') }
      );
      expect(env.CLAUDE_CONFIG_DIR).toBe(pinned);
    });

    it('merges extra env on top of base', () => {
      makeProfile('work');
      setDefault('work');
      const env = withClaudeProfile(
        { ANTHROPIC_API_KEY: 'sk-test' },
        { XDG_DATA_HOME: dataHome, FOO: 'bar' }
      );
      expect(env.ANTHROPIC_API_KEY).toBe('sk-test');
      expect(env.FOO).toBe('bar');
      expect(env.CLAUDE_CONFIG_DIR).toBe(join(profilesDir, 'work'));
    });

    it('leaves CLAUDE_CONFIG_DIR unset when nothing resolves', () => {
      const env = withClaudeProfile(undefined, { XDG_DATA_HOME: dataHome });
      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    });
  });
});
