/**
 * Re-exported from `src/lib/anthropic-errors.ts` — the Anthropic
 * SDK-to-`VendorError` mapping is generic to the vendor, not specific to
 * directory-sync, and is shared with `src/agent/confirmation.ts`'s
 * write-confirmation classifier. Kept as a re-export here (rather than
 * updating `client.ts`'s import path directly) so nothing else in this
 * directory needs to change.
 */
export { toVendorError } from "../../lib/anthropic-errors.js";
