/**
 * A boot-time check that the cheap-model classifiers can actually run.
 *
 * Exists because this project has now been bitten twice by the same shape of
 * problem: three features that call a cheap classifier model directly —
 * memory extraction, the write-confirmation gate, and the relevance rule —
 * degrade *silently* when the key is missing or unusable, and the process
 * starts and serves traffic looking entirely healthy. Anya replies normally
 * the whole time, because her replies run on `claude-cli` and the
 * subscription behind it is a completely separate credential from the API
 * key these three need.
 *
 * What that looked like in practice (2026-08-12): memory extraction had never
 * once run, and nobody knew, because "no memory was written" is
 * indistinguishable from "nothing worth remembering was said". The
 * confirmation gate was in the same state — it fails closed and returns
 * `"unclear"`, so a write could never be approved, and the only trace was a
 * log line nobody was looking for at the moment it mattered.
 *
 * **Switched from Anthropic to OpenAI for these three classifiers,
 * 2026-08-15**: the Anthropic account behind `ANTHROPIC_API_KEY` could not
 * take payment (a Hong Kong-issued card was declined at Anthropic's Console
 * billing), while the main conversation stays entirely unaffected — it never
 * used this key at all, only `claude-cli`. Picked `gpt-4.1-mini` specifically
 * (not `gpt-4o-mini`, the cheaper/older default choice) because it was the
 * only fast, non-reasoning-family OpenAI model with a real intelligence-index
 * score anywhere close to Haiku 4.5's, verified against Artificial Analysis's
 * independent benchmark rather than either vendor's own marketing:
 * `gpt-4o-mini` scored ~7, `gpt-4.1-mini` scored 15 (vs. Haiku 4.5's 24), and
 * every GPT-5-family "mini"/"nano" model — despite scoring higher still —
 * carries multi-second-to-90-second time-to-first-token latency at every
 * reasoning-effort level checked, which disqualifies it for a classifier that
 * runs synchronously inside a live reply.
 *
 * The check is deliberately **non-fatal**. `resolveDefaultProvider` throws when
 * the *main* model is unreachable, because a bot that cannot reply is not worth
 * starting. These three are different: a deployment with no API key is a
 * legitimate, useful configuration — Anya still answers, still uses tools,
 * still searches the archive. She just doesn't learn, and can't accept a
 * confirmation. That is a degraded mode to announce loudly, not a reason to
 * refuse to boot.
 */
import { VendorError } from "../lib/errors.js";
import { probeOpenAiClassifier } from "../lib/openai-classifier.js";
import type { Logger } from "../lib/logger.js";

export type ClassifierReadiness =
  | { readonly kind: "ready" }
  | { readonly kind: "no_key" }
  | {
      readonly kind: "unusable";
      readonly failure: string;
      readonly detail: string;
    };

export async function checkClassifierReadiness(
  config: { readonly apiKey: string; readonly model: string },
  deps: { readonly log: Logger },
): Promise<ClassifierReadiness> {
  if (config.apiKey.length === 0) {
    deps.log.warn(
      {
        affected: [
          "memory extraction",
          "write-confirmation gate",
          "relevance classifier",
        ],
      },
      "agent: OPENAI_API_KEY is not set — Anya will reply normally (her main " +
        "session uses the claude CLI) but will NOT remember anything, and no " +
        "write confirmation can ever be approved. This is a supported degraded " +
        "mode, not an error; set OPENAI_API_KEY to enable all three.",
    );
    return { kind: "no_key" };
  }

  const context = { event: "checkClassifierReadiness" };
  try {
    await probeOpenAiClassifier(config, context);
    deps.log.info(
      { model: config.model },
      "agent: cheap-model classifiers are ready (extraction, confirmation, relevance)",
    );
    return { kind: "ready" };
  } catch (cause: unknown) {
    // `probeOpenAiClassifier` only ever throws a `VendorError` — this guard
    // exists so a genuinely unexpected throw still surfaces with a useful
    // shape rather than a runtime crash on `.failure`.
    if (!(cause instanceof VendorError)) throw cause;
    const err = cause;
    // `billing` is called out by name because it is the one failure whose fix
    // is neither the key nor the code — an out-of-credit account reports the
    // same HTTP 429 a genuine rate limit does, which reads like "just retry"
    // until you look at the error body.
    const hint =
      err.failure === "billing"
        ? "the key is valid but the account cannot pay — add credits in the OpenAI console " +
          "(platform.openai.com → Settings → Billing)."
        : err.failure === "unauthorized"
          ? "the key was rejected — check it is current and not revoked."
          : "the API was unreachable or returned an unexpected error.";

    deps.log.error(
      { failure: err.failure, retryable: err.retryable, err },
      `agent: OPENAI_API_KEY is set but unusable — ${hint} Memory extraction, ` +
        "write confirmations and the relevance rule are all disabled until this is " +
        "fixed; Anya will still reply, because her main session uses the claude CLI.",
    );
    return { kind: "unusable", failure: err.failure, detail: hint };
  }
}
