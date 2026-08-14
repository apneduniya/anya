/**
 * The `AttachmentStore` port. No vendor type crosses this boundary
 * (agents/conventions/vendor-adapters.md rule 1) — `r2.ts` is the only file
 * that may import `@aws-sdk/client-s3`, enforced in `.oxlintrc.json`, same
 * posture as every other vendor in this codebase.
 */

export type AttachmentStatus = "stored" | "evicted" | "failed";

export interface StoredAttachment {
  readonly key: string;
  readonly body: Buffer;
  readonly contentType: string;
}

/**
 * Deliberately three methods, not a generic bucket client — `put`/`get`/
 * `delete` are the only operations anything in this codebase needs, and a
 * narrower port is a smaller surface for a future adapter (a disposable-VM
 * revisit path, per ADR 0004's own posture on this deployment) to have to
 * implement at all.
 */
export interface AttachmentStore {
  /** Idempotent — writing the same key twice overwrites, never errors. */
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** `null` when the key doesn't exist — evicted, or never stored — never
   * thrown as an error. A missing attachment is an ordinary, expected
   * state (see the chat archive plan's "honest I can't find it"
   * requirement), not a failure. */
  get(key: string): Promise<StoredAttachment | null>;
  /** Idempotent — deleting an already-gone key is not an error. */
  delete(key: string): Promise<void>;
}
