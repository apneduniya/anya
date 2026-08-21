/**
 * Reuses `src/attachments/r2.ts` directly (same relative-import reasoning
 * as `db.ts`) rather than re-implementing R2 access — it's a leaf module
 * with no dependency on the rest of `src/` beyond its own `types.ts`.
 */
import {
  createR2AttachmentStore,
  isR2Configured,
  type R2Config,
} from "../../src/attachments/r2.js";
import type { AttachmentStore } from "../../src/attachments/types.js";

function r2ConfigFromEnv(): R2Config {
  return {
    accountId: process.env.R2_ACCOUNT_ID ?? "",
    accessKeyId: process.env.R2_ACCESS_KEY_ID ?? "",
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? "",
    bucketName: process.env.R2_BUCKET_NAME ?? "",
    endpoint: process.env.R2_ENDPOINT ?? "",
  };
}

let cached: AttachmentStore | null | undefined;

/** `null` when R2 isn't configured in `viewer/.env` — same absent-means-
 * disabled posture as the main app, so the viewer still runs (chat text,
 * memories) without it; attachment content just can't be fetched. */
export function getAttachmentStore(): AttachmentStore | null {
  if (cached !== undefined) return cached;
  const config = r2ConfigFromEnv();
  cached = isR2Configured(config) ? createR2AttachmentStore(config) : null;
  return cached;
}
