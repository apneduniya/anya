/**
 * The single Anthropic call this whole pipeline makes. Uses
 * `client.messages.parse()` + `zodOutputFormat` (verified against the
 * installed SDK's own `.d.ts` — not assumed) rather than hand-rolled
 * tool-choice forcing: it validates the response against the schema
 * client-side and exposes a typed `parsed_output`, which is exactly "give me
 * back this shape or tell me it failed," with no extra parsing code needed
 * here.
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { Logger } from "../../lib/logger.js";
import { toVendorError } from "./errors.js";
import { buildMatchSchema, type RowMatch } from "./schema.js";

export interface MatchInputRow {
  readonly rowNumber: number;
  readonly domainText: string;
  readonly roleText: string;
}

export interface DomainOption {
  readonly slug: string;
  readonly name: string;
}

export interface RoleTierOption {
  readonly slug: string;
  readonly name: string;
}

export interface LlmMatchConfig {
  readonly apiKey: string;
  readonly model: string;
}

const SYSTEM_PROMPT = `You match free-text domain and role descriptions from a spreadsheet onto \
an organization's actual configured domains and role tiers. You are given the organization's \
real domain and role-tier options (slug + display name) and a batch of rows with raw text. For \
each row, pick the single best-matching domainSlug and roleTierSlug from the given options, or \
null if nothing plausible matches — never invent a slug that wasn't given to you. Mark confidence \
"low" for anything you're not confident about, and explain briefly in "issue" whenever either \
slug is null or confidence is "low". A missed match is far better than a wrong one.`;

function buildUserPrompt(
  rows: readonly MatchInputRow[],
  domains: readonly DomainOption[],
  roleTiers: readonly RoleTierOption[],
): string {
  return JSON.stringify(
    {
      domains: domains.map((d) => ({ slug: d.slug, name: d.name })),
      roleTiers: roleTiers.map((r) => ({ slug: r.slug, name: r.name })),
      rows: rows.map((r) => ({
        rowNumber: r.rowNumber,
        domainText: r.domainText,
        roleText: r.roleText,
      })),
    },
    null,
    2,
  );
}

/**
 * One call per invocation — the whole batch, not one call per row (ADR 0009:
 * cost and, more importantly, a single failure means nothing partially
 * normalised needs reconciling against).
 */
export async function matchRowsToOrganization(
  config: LlmMatchConfig,
  deps: { log: Logger },
  rows: readonly MatchInputRow[],
  domains: readonly DomainOption[],
  roleTiers: readonly RoleTierOption[],
): Promise<readonly RowMatch[]> {
  if (rows.length === 0) return [];

  const client = new Anthropic({ apiKey: config.apiKey });
  const schema = buildMatchSchema(
    domains.map((d) => d.slug),
    roleTiers.map((r) => r.slug),
  );

  let message;
  try {
    message = await client.messages.parse({
      model: config.model,
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      messages: [
        { role: "user", content: buildUserPrompt(rows, domains, roleTiers) },
      ],
      output_config: { format: zodOutputFormat(schema) },
    });
  } catch (cause) {
    throw toVendorError(cause, {
      event: "matchRowsToOrganization",
      rowCount: rows.length,
    });
  }

  deps.log.info(
    {
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      stopReason: message.stop_reason,
    },
    "directory: LLM domain/role matching call complete",
  );

  // stop_reason "max_tokens" means the output may be truncated/incomplete —
  // parsed_output could still be non-null (a partial JSON object that
  // happened to parse) but must not be trusted as if it covers every row.
  if (message.stop_reason === "max_tokens") {
    throw toVendorError(
      new Error(
        "response truncated at max_tokens — batch is too large for one call",
      ),
      {
        event: "matchRowsToOrganization",
        rowCount: rows.length,
      },
    );
  }
  if (message.parsed_output === null) {
    throw toVendorError(
      new Error(
        `model response did not match the expected schema (stop_reason: ${message.stop_reason})`,
      ),
      {
        event: "matchRowsToOrganization",
        rowCount: rows.length,
      },
    );
  }

  return message.parsed_output.matches;
}
