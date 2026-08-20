/**
 * The only place OpenAI's transcription endpoint is called (mirrors
 * `embeddings/openai/index.ts`'s own header exactly) — `fetch` against the
 * REST endpoint with a native `FormData`/`Blob` multipart body, not the
 * `openai` package: the same "one POST does not justify a dependency"
 * reasoning, and it keeps this codebase's only outbound call to OpenAI's
 * audio API in one small, fully-controlled file.
 *
 * **Model choice — `whisper-1`, not OpenAI's own stated "recommended for
 * general transcription" `gpt-4o-transcribe`, a real disclosed tradeoff, not
 * an oversight**: verified empirically 2026-08-14 by calling both against a
 * real, tiny ogg/opus test file — `whisper-1` returns
 * `{"text": "...", "usage": {"type": "duration", "seconds": N}}`, a real
 * reported duration this codebase needs for `TranscriptionResult
 * .durationSeconds` (P25's length-cap disclosure). `gpt-4o-transcribe` and
 * `gpt-4o-mini-transcribe` instead return `{"type": "tokens", ...}` — no
 * duration at all, only token counts, meaning those two models would need a
 * second, token-based billing path (`usage/pricing.ts`'s `TokenRates` shape)
 * and would still leave duration unavailable for a length-cap message.
 * `whisper-1`'s accuracy relative to the newer models was **not**
 * independently verified here (the empirical test above used a pure sine
 * tone, not real speech, so it says nothing about relative transcription
 * quality) — this is a real, named tradeoff (simplicity and a verified,
 * duration-carrying response shape, over OpenAI's own stated preference for
 * the newer models), not a proven-optimal choice.
 *
 * Format support: OpenAI's own docs guide (developers.openai.com/api/docs
 * /guides/speech-to-text, fetched 2026-08-14) lists mp3/mp4/mpeg/mpga/m4a
 * /wav/webm but conspicuously omits ogg/opus — WhatsApp's own real voice-note
 * format (`audio/ogg; codecs=opus`). Rather than trust that ambiguous
 * omission or add an `ffmpeg` conversion dependency to work around it, this
 * was verified directly: a real ogg/opus file (generated via `ffmpeg
 * -f lavfi -i "sine=..." -c:a libopus`, matching WhatsApp's own mono/48kHz
 * opus encoding) was sent to the real `whisper-1`, `gpt-4o-transcribe`, and
 * `gpt-4o-mini-transcribe` endpoints — all three returned HTTP 200 with no
 * format-rejection error. ogg/opus is accepted directly; no conversion step
 * or new system dependency is needed.
 *
 * **A second, real bug this same verification caught** (2026-08-14, running
 * this file's own code end to end against the live API, not just a curl
 * reproduction): the real API rejects the multipart part's Content-Type
 * *with* a codec parameter — `audio/ogg; codecs=opus`, WhatsApp's actual full
 * mimetype and `InboundVoiceNote.mimeType`'s real value — with `400
 * Unrecognized file format`, even though it accepts a bare `audio/ogg`
 * cleanly. `stripMimeTypeParameters` below exists solely to fix this: the
 * *base* type is sent to OpenAI; the full value (with the codec parameter)
 * is preserved everywhere else in this codebase (archival, `InboundVoiceNote`
 * itself) since only this one call site needs the stripped form.
 */
function stripMimeTypeParameters(mimeType: string): string {
  return (mimeType.split(";")[0] ?? mimeType).trim();
}
import { z } from "zod";
import type { Logger } from "../../lib/logger.js";
import type { Transcriber, TranscriptionResult } from "../types.js";

const ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";

/** Source: developers.openai.com/api/docs/pricing, verified 2026-08-14
 * (official page, not an aggregator) — "$0.006 / minute". Read by
 * `usage/pricing.ts`'s `computeTranscriptionCostUsd`, not duplicated there,
 * since this is the one file that knows which model is actually in use. */
export const WHISPER_1_RATE_PER_MINUTE_USD = 0.006;

const MODEL = "whisper-1";

/** Generous relative to `embeddings/openai/index.ts`'s 5s: transcription is
 * real audio processing, not a single small-vector call, and a voice note up
 * to this codebase's own length cap (`turn.ts`'s `MAX_VOICE_NOTE_BYTES`,
 * roughly 10 minutes of audio) needs real headroom to process — the Whisper
 * API is batch-only (no streaming, confirmed via research), so there is no
 * partial-result path to fall back to on a slow response, only this
 * timeout. */
const TIMEOUT_MS = 30_000;

const responseSchema = z.object({
  text: z.string(),
  usage: z.object({ seconds: z.number() }).optional(),
});

export interface OpenAiTranscriberConfig {
  readonly apiKey: string;
}

export function createOpenAiTranscriber(
  config: OpenAiTranscriberConfig,
  deps: { readonly log: Logger },
): Transcriber {
  return {
    async transcribe(
      audio: Buffer,
      mimeType: string,
    ): Promise<TranscriptionResult | null> {
      if (config.apiKey.length === 0 || audio.byteLength === 0) return null;

      try {
        const form = new FormData();
        form.append("model", MODEL);
        form.append(
          "file",
          new Blob([new Uint8Array(audio)], {
            type: stripMimeTypeParameters(mimeType),
          }),
          "voice-note",
        );

        const response = await fetch(ENDPOINT, {
          method: "POST",
          headers: { authorization: `Bearer ${config.apiKey}` },
          body: form,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });

        if (!response.ok) {
          deps.log.warn(
            { status: response.status },
            "voice: transcription provider returned a non-OK status",
          );
          return null;
        }

        const parsed = responseSchema.safeParse(await response.json());
        if (!parsed.success) {
          deps.log.warn(
            { issues: parsed.error.issues.length },
            "voice: transcription response did not match the expected shape",
          );
          return null;
        }

        // `usage.seconds` absent would mean no real figure to bill against —
        // treated the same as any other parse failure (`null`) rather than
        // guessed at, matching this file's own "never invent a cost" posture.
        if (parsed.data.usage === undefined) {
          deps.log.warn(
            "voice: transcription response carried no usage.seconds — cannot bill or cap on it",
          );
          return null;
        }

        deps.log.debug(
          { durationSeconds: parsed.data.usage.seconds },
          "voice: transcription succeeded",
        );
        return {
          text: parsed.data.text,
          durationSeconds: parsed.data.usage.seconds,
        };
      } catch (err: unknown) {
        deps.log.warn(
          { err },
          "voice: transcription call failed — the voice note will be reported as unable to transcribe",
        );
        return null;
      }
    },
  };
}
