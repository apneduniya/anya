import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PermissionHandler } from '@rocky-proxy/core';
import { describe, expect, it } from 'vitest';
import { handleCodexServerRequest } from './approvals.js';
import { NOTIFICATION_DISPOSITION } from './normalize.js';

// Version-drift guard: these assertions read the VENDORED generated protocol
// unions and prove our hand-maintained routing covers every method Codex
// exposes. Combined with the compile-time guards (NOTIFICATION_DISPOSITION
// `satisfies`, approvals `assertNever`, methods.ts), a `pnpm codex:regen-protocol`
// that introduces a new method fails BOTH tsc and these tests at exactly that
// method — the "always up to date" guarantee.

const genDir = join(dirname(fileURLToPath(import.meta.url)), 'protocol', 'generated');

/** Extract the `"method": "…"` string literals from a generated union file. */
function methodsOf(relPath: string): string[] {
  const src = readFileSync(join(genDir, relPath), 'utf8');
  const out = new Set<string>();
  for (const m of src.matchAll(/"method":\s*"([^"]+)"/g)) out.add(m[1]!);
  return [...out].sort();
}

describe('Codex protocol completeness (vs vendored generated unions)', () => {
  it('NOTIFICATION_DISPOSITION classifies exactly every ServerNotification method', () => {
    const generated = methodsOf('ServerNotification.ts');
    const classified = Object.keys(NOTIFICATION_DISPOSITION).sort();
    expect(classified).toEqual(generated);
  });

  it('approvals handles every ServerRequest method (never the "Unhandled" default)', async () => {
    const methods = methodsOf('ServerRequest.ts');
    expect(methods.length).toBeGreaterThan(0);
    const deny: PermissionHandler = () => ({ behavior: 'deny' });
    // Params that satisfy every branch's field accesses.
    const params = {
      itemId: 'i',
      command: 'c',
      reason: 'r',
      questions: [],
      permissions: { network: null, fileSystem: null },
      serverName: 's',
      message: 'm',
    };
    for (const method of methods) {
      try {
        await handleCodexServerRequest(method, params, deny);
      } catch (e) {
        // attestation/generate + account/chatgptAuthTokens/refresh legitimately
        // throw their OWN clear errors; only the exhaustive-default is forbidden.
        expect(String((e as Error).message)).not.toMatch(/Unhandled Codex server request/);
      }
    }
  });

  it('ClientRequest exposes a broad method surface (sanity)', () => {
    // Not asserting an exact count (it grows with Codex); just that the vendored
    // union is present and substantial, so `call<M>` covers the real surface.
    expect(methodsOf('ClientRequest.ts').length).toBeGreaterThan(80);
  });
});
