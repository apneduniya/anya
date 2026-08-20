/**
 * Reproduces zaileys' own internal, undocumented `uniqueId` hash — the value
 * it assigns to `MessageContext.uniqueId`, which `normalise.ts`'s
 * `toInboundMessage` maps onto `InboundMessage.id`, which
 * `transport/repository.ts`'s `recordInboundMessage` stores as
 * `messages.providerMessageId`.
 *
 * Why this exists at all (plan 0006 D8): a `delete` event's `key` field is
 * the *original* message's own key (`{ remoteJid, id, fromMe }`, verified by
 * reading zaileys' bundled source) — the same triple `uniqueId` is computed
 * from. To find which `messages` row a deletion targets, the only option is
 * to recompute the identical hash and look up `providerMessageId` by it;
 * zaileys exposes no public function that does this itself.
 *
 * Verified byte-for-byte against `node_modules/.pnpm/zaileys@4.8.5.../zaileys/
 * dist/index.mjs` (search for the minified `us`/`ls`/`cs` functions) on
 * 2026-08-14 — this is a real reproduction of installed vendor code, not an
 * invented approximation. It is also, unavoidably, a coupling to an internal
 * implementation detail with no semver contract: a future zaileys version is
 * free to change this hash without notice, which would silently break
 * deletion correlation (not message receipt itself — only this one feature).
 * `transport.contract.ts`'s live suite should exercise a real send-then-delete
 * round-trip against the real adapter periodically to catch that regression;
 * see that file's own delete-event test.
 */

const FNV_OFFSET_BASIS = 2166136261;
const FNV_SECOND_SEED = 2646966556;
const FNV_PRIME = 16777619;

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

/** The raw Baileys key triple a WhatsApp message/delete event key carries —
 * deliberately the vendor-neutral subset `normalise.ts` and this module both
 * need, never the full `WAMessageKey` (rule 11: no vendor type crosses this
 * boundary further than it has to). */
export interface ZaileysMessageKey {
  readonly remoteJid: string | null;
  readonly id: string | null;
  readonly fromMe: boolean;
}

/**
 * Mirrors zaileys' internal `us(key)` exactly: double FNV-1a-32 over
 * `` `${remoteJid}|${id}|${fromMe ? "1" : "0"}` ``, each half hex-encoded to
 * 8 characters and concatenated, uppercased.
 */
export function computeZaileysUniqueId(key: ZaileysMessageKey): string {
  const input = `${key.remoteJid ?? ""}|${key.id ?? ""}|${
    key.fromMe ? "1" : "0"
  }`;
  const first = fnv1a32(input, FNV_OFFSET_BASIS).toString(16).padStart(8, "0");
  const second = fnv1a32(input, FNV_SECOND_SEED).toString(16).padStart(8, "0");
  return (first + second).toUpperCase();
}
