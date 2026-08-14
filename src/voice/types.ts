/**
 * The `Transcriber` port (plan 0005 Phase 8). One method, deliberately, same
 * "no vendor type crosses this boundary" reasoning as `embeddings/types.ts`'s
 * `Embedder` (ADR 0014, rule 11): callers see plain text and a duration in
 * seconds, never an OpenAI response shape.
 */

export interface TranscriptionResult {
  readonly text: string;
  /** The real duration OpenAI's own API reported back (`usage.seconds` on a
   * successful response), never estimated — this is what `usage/pricing.ts`'s
   * `computeTranscriptionCostUsd` bills against, so it must be the vendor's
   * own figure, not `InboundVoiceNote.sizeBytes`'s byte-count proxy (that
   * proxy is only ever used pre-flight, for the length cap, before a real
   * duration is known). */
  readonly durationSeconds: number;
}

export interface Transcriber {
  /**
   * `null` on any failure — a non-OK response, an unparseable response
   * shape, a timeout — never a throw. Mirrors `Embedder.embed`'s "no signal"
   * convention: the caller (`turn.ts`) treats `null` as "couldn't transcribe
   * this voice note" and replies with a plain, honest, deterministic message
   * rather than silently dropping the message or fabricating a transcript.
   */
  transcribe(
    audio: Buffer,
    mimeType: string,
  ): Promise<TranscriptionResult | null>;
}
