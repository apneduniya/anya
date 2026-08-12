/**
 * The `Embedder` port (ADR 0014). One method, deliberately.
 *
 * No vendor type crosses this boundary (rule 11): callers see `number[]` and a
 * dimension count, never an OpenAI response shape. Adding a provider — or the
 * local model ADR 0014 names as the revisit path — is a new directory plus one
 * line at the composition root.
 */

/** Chosen in ADR 0014: 512 rather than the model's default 1,536, because a
 * vector is derived data and 1,536 dims would spend ~12% of Neon's free-plan
 * storage quota on a cache. Recorded here, not at the call site, because
 * changing it invalidates every stored vector and must be a visible decision. */
export const EMBEDDING_DIMENSIONS = 512;

export interface Embedder {
  /**
   * `null` on any failure, never a throw and never a zero vector.
   *
   * Recall must degrade to full-text plus trigram when embeddings are
   * unavailable (ADR 0014), and a zero vector would not degrade — it would
   * rank every row as equally similar, which is worse than having no signal
   * at all. `null` says "no signal"; callers drop the term.
   */
  embed(text: string): Promise<readonly number[] | null>;
}
