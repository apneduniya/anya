/**
 * A deterministic `Embedder` for tests — no network, no key, no cost.
 *
 * Not a random vector: identical text must produce an identical embedding, or
 * a test asserting "the same query finds the same row" would be flaky. A
 * character-code hash spread across the dimensions is enough for that, and
 * enough for "different text produces a different vector" — it is deliberately
 * **not** semantically meaningful, so no test can accidentally start asserting
 * real retrieval quality against a fake.
 */
import { EMBEDDING_DIMENSIONS, type Embedder } from "../types.js";

export interface FakeEmbedderOptions {
  /** Makes the failure path testable: recall must still work when embedding
   * is unavailable, and that branch needs a way to be exercised. */
  readonly failing?: boolean;
}

export function createFakeEmbedder(
  options: FakeEmbedderOptions = {},
): Embedder {
  return {
    async embed(text: string): Promise<readonly number[] | null> {
      if (options.failing) return null;
      const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
      for (let i = 0; i < text.length; i++) {
        const slot = (text.charCodeAt(i) * (i + 1)) % EMBEDDING_DIMENSIONS;
        vector[slot] = (vector[slot] ?? 0) + 1;
      }
      // Normalised, because cosine distance on unnormalised vectors of wildly
      // different magnitudes ranks by length rather than direction.
      const norm = Math.sqrt(vector.reduce((s, v) => s + v * v, 0));
      return norm === 0 ? vector : vector.map((v) => v / norm);
    },
  };
}
