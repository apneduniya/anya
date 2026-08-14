/**
 * A boot-time check that the cheap-model classifiers can actually run.
 *
 * Exists because this project has now been bitten twice by the same shape of
 * problem: three features that call the Anthropic SDK directly — memory
 * extraction, the write-confirmation gate, and the relevance rule — degrade
 * *silently* when the key is missing or unusable, and the process starts and
 * serves traffic looking entirely healthy. Anya replies normally the whole
 * time, because her replies run on `claude-cli` and the subscription behind it
 * is a completely separate credential from the API key these three need.
 *
 * What that looked like in practice (2026-08-12): memory extraction had never
 * once run, and nobody knew, because "no memory was written" is
 * indistinguishable from "nothing worth remembering was said". The
 * confirmation gate was in the same state — it fails closed and returns
 * `"unclear"`, so a write could never be approved, and the only trace was a
 * log line nobody was looking for at the moment it mattered.
 *
 * The check is deliberately **non-fatal**. `resolveDefaultProvider` throws when
 * the *main* model is unreachable, because a bot that cannot reply is not worth
 * starting. These three are different: a deployment with no API key is a
 * legitimate, useful configuration — Anya still answers, still uses tools,
 * still searches the archive. She just doesn't learn, and can't accept a
 * confirmation. That is a degraded mode to announce loudly, not a reason to
 * refuse to boot.
 */
import Anthropic from "@anthropic-ai/sdk";
import { toVendorError } from "../lib/anthropic-errors.js";
import type { Logger } from "../lib/logger.js";

export type ClassifierReadiness =
  | { readonly kind: "ready" }
  | { readonly kind: "no_key" }
  | {
      readonly kind: "unusable";
      readonly failure: string;
      readonly detail: string;
    };

/** Smallest possible real call. One token out, cheapest model — the point is to
 * learn whether the credential can transact at all, not to get an answer. */
const PROBE_MAX_TOKENS = 1;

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
      "agent: ANTHROPIC_API_KEY is not set — Anya will reply normally (her main " +
        "session uses the claude CLI) but will NOT remember anything, and no " +
        "write confirmation can ever be approved. This is a supported degraded " +
        "mode, not an error; set ANTHROPIC_API_KEY to enable all three.",
    );
    return { kind: "no_key" };
  }

  try {
    await new Anthropic({ apiKey: config.apiKey }).messages.create({
      model: config.model,
      max_tokens: PROBE_MAX_TOKENS,
      messages: [{ role: "user", content: "ok" }],
    });
    deps.log.info(
      { model: config.model },
      "agent: cheap-model classifiers are ready (extraction, confirmation, relevance)",
    );
    return { kind: "ready" };
  } catch (cause: unknown) {
    const err = toVendorError(cause, { event: "checkClassifierReadiness" });
    // `billing` is called out by name because it is the one failure whose fix
    // is neither the key nor the code — a valid credential on an account with
    // no credits returns HTTP 400, which reads like a malformed request until
    // you look at the message.
    const hint =
      err.failure === "billing"
        ? "the key is valid but the account cannot pay — add credits in the Anthropic console. " +
          "Note a Claude Pro/Max subscription does NOT include API credits; they are billed separately."
        : err.failure === "unauthorized"
          ? "the key was rejected — check it is current and not revoked."
          : "the API was unreachable or returned an unexpected error.";

    deps.log.error(
      { failure: err.failure, retryable: err.retryable, err },
      `agent: ANTHROPIC_API_KEY is set but unusable — ${hint} Memory extraction, ` +
        "write confirmations and the relevance rule are all disabled until this is " +
        "fixed; Anya will still reply, because her main session uses the claude CLI.",
    );
    return { kind: "unusable", failure: err.failure, detail: hint };
  }
}
