/**
 * A deterministic `Transcriber` for tests — no network, no key, no cost.
 * Mirrors `embeddings/fake/index.ts`'s reasoning exactly.
 */
import type { Transcriber, TranscriptionResult } from "../types.js";

export interface FakeTranscriberOptions {
  /** Makes the failure path testable — `turn.ts`'s "couldn't transcribe"
   * reply needs a way to be exercised without a real provider outage. */
  readonly failing?: boolean;
  /** Defaults to a fixed, recognisable transcript so a live test can assert
   * on it without depending on any real speech content. */
  readonly text?: string;
  readonly durationSeconds?: number;
}

export function createFakeTranscriber(
  options: FakeTranscriberOptions = {},
): Transcriber {
  return {
    async transcribe(): Promise<TranscriptionResult | null> {
      if (options.failing) return null;
      return {
        text: options.text ?? "this is a fake transcribed voice note",
        durationSeconds: options.durationSeconds ?? 3,
      };
    },
  };
}
