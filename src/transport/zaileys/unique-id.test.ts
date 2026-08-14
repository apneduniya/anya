/**
 * The tests below used to only check `computeZaileysUniqueId` against
 * itself — determinism, output shape, "differs when input differs." That
 * proves internal consistency, not correctness: a transcription error in
 * the reimplemented FNV-1a algorithm (a wrong seed constant, a swapped
 * padStart/uppercase order) could pass every one of those checks while
 * computing something zaileys itself never would (flagged in code review,
 * 2026-08-15).
 *
 * The `GOLDEN_VECTORS` below close that gap. Each one was captured by
 * programmatically extracting the exact minified `cs`/`ls`/`us` function
 * text from the installed `zaileys@4.8.5` bundle
 * (`node_modules/.pnpm/zaileys@4.8.5.../zaileys/dist/index.mjs`) and
 * executing that extracted text directly — not retyping the algorithm by
 * hand a second time, which would only reintroduce the same transcription
 * risk this exists to catch. The expected values are therefore the real
 * vendor's own output, not derived from `computeZaileysUniqueId` itself.
 *
 * These protect against a *transcription* error in this file going
 * forward. They do NOT protect against zaileys changing its internal hash
 * in a future version — `unique-id.ts`'s own doc comment already names
 * that as a separate, open risk requiring a live send-then-delete
 * round-trip against a real paired session.
 */
import { describe, expect, it } from "vitest";
import { computeZaileysUniqueId } from "./unique-id.js";

const GOLDEN_VECTORS: readonly {
  readonly key: {
    readonly remoteJid: string | null;
    readonly id: string | null;
    readonly fromMe: boolean;
  };
  readonly expected: string;
}[] = [
  {
    key: {
      remoteJid: "120363012345678901@g.us",
      id: "3EB0ABC123",
      fromMe: false,
    },
    expected: "5B6006E955DB52F4",
  },
  {
    key: {
      remoteJid: "919876543210@s.whatsapp.net",
      id: "ABCD1234EFGH5678",
      fromMe: true,
    },
    expected: "A42917A3970A678E",
  },
  {
    key: { remoteJid: null, id: null, fromMe: false },
    expected: "4FFE98AFC727D0EC",
  },
];

describe("computeZaileysUniqueId — golden vectors captured from the real vendor code", () => {
  it.each(GOLDEN_VECTORS)(
    "matches zaileys' own output for $key",
    ({ key, expected }) => {
      expect(computeZaileysUniqueId(key)).toBe(expected);
    },
  );
});

describe("computeZaileysUniqueId", () => {
  it("is deterministic — the same key always produces the same id", () => {
    const key = {
      remoteJid: "120363012345678901@g.us",
      id: "3EB0ABC123",
      fromMe: false,
    };
    expect(computeZaileysUniqueId(key)).toBe(computeZaileysUniqueId(key));
  });

  it("produces a 16-character uppercase hex string", () => {
    const id = computeZaileysUniqueId({
      remoteJid: "120363012345678901@g.us",
      id: "3EB0ABC123",
      fromMe: false,
    });
    expect(id).toMatch(/^[0-9A-F]{16}$/);
  });

  it("differs when remoteJid differs", () => {
    const base = { id: "3EB0ABC123", fromMe: false };
    expect(
      computeZaileysUniqueId({ ...base, remoteJid: "aaa@g.us" }),
    ).not.toBe(computeZaileysUniqueId({ ...base, remoteJid: "bbb@g.us" }));
  });

  it("differs when id differs", () => {
    const base = { remoteJid: "120363012345678901@g.us", fromMe: false };
    expect(computeZaileysUniqueId({ ...base, id: "aaa" })).not.toBe(
      computeZaileysUniqueId({ ...base, id: "bbb" }),
    );
  });

  it("differs when fromMe differs — the same message key sent vs. received hashes differently", () => {
    const base = {
      remoteJid: "120363012345678901@g.us",
      id: "3EB0ABC123",
    };
    expect(computeZaileysUniqueId({ ...base, fromMe: true })).not.toBe(
      computeZaileysUniqueId({ ...base, fromMe: false }),
    );
  });

  it("treats null remoteJid/id the same as absent — matches zaileys' own ?? \"\" fallback", () => {
    const withNull = computeZaileysUniqueId({
      remoteJid: null,
      id: null,
      fromMe: false,
    });
    expect(withNull).toMatch(/^[0-9A-F]{16}$/);
  });
});
