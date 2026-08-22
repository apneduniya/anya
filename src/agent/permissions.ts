/**
 * ADR 0011 §3 layer 3: the `PermissionHandler` backstop. Closed over the
 * resolved capability set and sender at session construction time —
 * rocky-proxy's `PermissionRequest` carries no requesting-human identity
 * (verified against source, `docs/decisions/0010-vendoring-rocky-proxy.md`),
 * so there is no other point at which "who is this for" could be known.
 *
 * This handler only ever *consumes* an already-`"approved"` confirmation
 * (`confirmation.ts`'s bottom half) — it never classifies a human's reply
 * itself. Classification happens in `turn.ts`, before a session is even
 * constructed, against the chat message that arrives as this turn's input,
 * which a `PermissionRequest` has no access to.
 */
import type { PermissionDecision, PermissionRequest } from "@rocky-proxy/sdk";
import { mcpServerNameOf, pipedreamConnectionIdOf, unqualifyMcpTool } from "./capabilities.js";
import {
  createPendingConfirmation,
  loadApprovedConfirmation,
  loadRecentResolvedConfirmations,
  recordAutoApprovedConfirmation,
  resolveConfirmation,
} from "./confirmation.js";
import { quoted } from "./untrusted.js";
import { checkWriteAllowlist, type WriteAllowlistConfig } from "./write-allowlist.js";
import { ARCHIVE_MCP_SERVER_NAME } from "../tools/archive/server.js";
import { classifyArchiveTool } from "../tools/archive/tool-classification.js";
import { MEMORY_MCP_SERVER_NAME } from "../tools/memory/server.js";
import { classifyMemoryTool } from "../tools/memory/tool-classification.js";
import { RECALL_MCP_SERVER_NAME } from "../tools/recall/server.js";
import { classifyRecallTool } from "../tools/recall/tool-classification.js";
import { ROSTER_MCP_SERVER_NAME } from "../tools/roster/server.js";
import { classifyRosterTool } from "../tools/roster/tool-classification.js";
import { ROLES_MCP_SERVER_NAME } from "../tools/roles/server.js";
import { classifyRolesTool } from "../tools/roles/tool-classification.js";
import { CONNECTIONS_MCP_SERVER_NAME } from "../tools/connections/server.js";
import { classifyConnectionsTool } from "../tools/connections/tool-classification.js";
import { AUTOMATIONS_MCP_SERVER_NAME } from "../tools/automations/server.js";
import { AUTOMATION_OUTPUT_MCP_SERVER_NAME } from "../tools/automations/output-server.js";
import {
  classifyAutomationOutputTool,
  classifyAutomationsTool,
} from "../tools/automations/tool-classification.js";
import { WORKSPACE_MCP_SERVER_NAME } from "../tools/workspace/server.js";
import { classifyWorkspaceTool } from "../tools/workspace/tool-classification.js";
import { BROWSER_MCP_SERVER_NAME } from "../tools/browser/server.js";
import { classifyBrowserTool } from "../tools/browser/tool-classification.js";
import type { Db } from "../db/index.js";
import type { Logger } from "../lib/logger.js";
import type { Clock } from "../lib/time.js";
import type { ResourceScope } from "../scope/types.js";
import { pipedreamConnections } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { loadCachedTool } from "../tools/pipedream/repository.js";
import { classifyPipedreamTool } from "../tools/pipedream/tool-classification.js";
import type { Jid } from "../transport/types.js";

export interface PermissionHandlerDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly senderJid: Jid;
  /** The chat this session's triggering message came from. Confirmations are
   * scoped to it so an approval given in one conversation can never unlock a
   * write attempted in another — see `pending_confirmations.chatId`. */
  readonly chatId: Jid;
  /**
   * Every tool this session may use at all — ADR 0011 §3 layer 2, re-checked
   * here rather than trusted because the session was scoped upstream.
   *
   * Named `permittedTools`, not `allowedTools`, and the rename is the point: the
   * SDK's own `allowedTools` means *pre-approved* and is a strictly narrower,
   * reads-only list (`agent/capabilities.ts`'s `preApprovedTools`). Sharing one
   * name for both is how the two got conflated in the first place, which left
   * every write pre-approved and this handler never invoked.
   *
   * A name absent from this set is denied outright, which is also the only thing
   * standing between the model and the Claude CLI's built-in tools.
   */
  readonly permittedTools: ReadonlySet<string>;
  readonly log: Logger;
  /** `config.safety.dryRun` (ADR 0011 §5.5): a write-classified attempt is
   * logged as "would execute" and denied before it ever reaches
   * `pending_confirmations` or a real vendor call — the same posture this
   * flag already applies to every other write path (WhatsApp sends). */
  readonly dryRun: boolean;
  /**
   * This turn's ambient browser-profile scope (`workspace/scope.ts`'s
   * `ambientWorkspaceScope`), or `null` when the browser server never
   * mounted this turn. `classifyBrowserTool` is the one classifier in this
   * codebase that isn't a pure function of tool name alone — a group-scope
   * profile confirms *every* action, private confirms only state-changing
   * ones — so it needs this in hand, the same way every other closed-over
   * per-turn identity here does.
   */
  readonly browserAmbientScope?: ResourceScope | null;
  /** `config.writeAllowlist` — see `write-allowlist.ts`'s own header for
   * what this can and cannot ever pre-approve. */
  readonly writeAllowlist: WriteAllowlistConfig;
  /**
   * This turn's ambient workspace scope (`workspace/scope.ts`'s
   * `ambientWorkspaceScope`) — **added 2026-08-22, adversarial review**,
   * closing a real gap: `write-allowlist.ts`'s `write_file` rule needs this
   * to tell "this call's default target is my own private workspace" from
   * "this call's default target is a group's shared one," since the rule
   * only ever inspected the call's own (optional) `scope` *argument* and
   * had no way to see what an *omitted* one actually defaults to. `null`
   * when it couldn't be computed — treated as "not private," same fail-
   * toward-asking-a-human posture as everything else in this handler.
   */
  readonly workspaceAmbientScope: ResourceScope | null;
}

/**
 * What the confirmation row records, and what the model is told to say.
 *
 * The vendor's own `description` is preferred when it exists, but for a
 * self-authored MCP server it does not: a real `pending_confirmations` row from a
 * live share read `use the tool "Share"` while the arguments sat in
 * `input_snapshot` as opaque JSON. That is a useless audit trail — after an
 * incident, "what did she actually get approval for" should be answerable by
 * reading the row, not by decoding a blob per tool.
 *
 * So the arguments are summarised into the description too. Kept to scalar
 * values and truncated: an argument can carry arbitrary text (a Notion page
 * title, a memory's content), this string is stored *and* quoted into a prompt,
 * and neither is a place to paste an unbounded payload.
 */
function describeAction(request: PermissionRequest): string {
  const base =
    request.description ??
    request.title ??
    `use the tool "${request.displayName ?? request.toolName}"`;
  const args = summariseInput(request.input);
  return args === null ? base : `${base} — with ${args}`;
}

/**
 * Structural equality, independent of key order — two tool calls built from
 * the same logical arguments can still emit JSON keys in a different order
 * (a model generates each call independently), so a plain `JSON.stringify`
 * comparison would reject a genuinely matching call as often as it catches a
 * real mismatch. No new dependency added for this: sorting keys recursively
 * before comparing is a few lines, and this codebase records why before
 * adding one at all (AGENTS.md).
 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Free-text explanatory fields every write tool in this codebase accepts
 * (`forget`/`share`/`grant_role` all take a `reason`; `revoke_connection`
 * takes an optional one) — never something that decides WHAT an action
 * targets. The model composes this text fresh on each call rather than
 * quoting it back verbatim, so requiring it to match exactly would reject
 * the same, correctly-targeted retry just because its explanation was
 * reworded — a false mismatch, not a caught one. Observed live, 2026-08-14:
 * without this exclusion, a real confirmed `share` retry (same memory, same
 * target, differently-worded `reason`) was rejected twice in a row.
 * Deliberately a small, explicit set rather than "ignore anything that
 * looks descriptive" — silently over-excluding would just reopen the exact
 * hole this check exists to close.
 *
 * `create_automation`'s top-level `label` joined this set for the identical
 * reason, found live 2026-08-20: since every turn is a fresh session with no
 * persisted memory of the exact string it typed into a prior tool call (ADR
 * 0011 §1), the model re-composes `label` from scratch on each retry rather
 * than quoting itself verbatim — observed drifting between attempts (e.g.
 * gaining a version suffix) and looping the confirmation indefinitely,
 * never converging, until the test was killed by hand. `label` is purely a
 * human-facing display string (`list_automations`'/the success reply's own
 * text) — nothing reads it to decide what the automation does, whom it
 * targets, or when it fires, so excluding it from the match carries none of
 * the risk that excluding `trigger`/`instructions`/`shareWith`/`postTo`
 * would. This is the top-level field only — `shareTargetSchema`'s nested
 * `label` (a group's real name, which *does* decide a share's target) and
 * `postTo.label` are untouched, since `withoutDescriptiveFields` only ever
 * deletes a key at the object's own top level, never recursively.
 */
const DESCRIPTIVE_ONLY_FIELDS: ReadonlySet<string> = new Set(["reason", "label"]);

function withoutDescriptiveFields(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input;
  }
  const rest = { ...(input as Record<string, unknown>) };
  for (const field of DESCRIPTIVE_ONLY_FIELDS) delete rest[field];
  return rest;
}

function inputsMatch(a: unknown, b: unknown): boolean {
  return canonicalJson(withoutDescriptiveFields(a)) === canonicalJson(withoutDescriptiveFields(b));
}

const MAX_ARG_CHARS = 120;

/**
 * A field name shaped like `memoryId`, `roleTierId`, `connectionId` — an
 * internal reference, never something meant for a human to read. Skipped
 * from the rendered summary for the same reason nested objects are: this
 * text exists to become part of what the model SAYS to a person, and a raw
 * id has no business there.
 *
 * Added after a real observed failure (2026-08-14 live rehearsal, plan 0006):
 * this description is the model's own source for composing its confirmation
 * message, and it was seen quoting a shortened, wrong copy of a `memoryId`
 * from here straight into its reply — which then propagated into a real
 * mismatched tool call on the following turn, since there is nothing else
 * tying the executed call back to what was reviewed (see this file's own
 * `approved` branch below, which allows a confirmed call through by tool
 * name alone). The full value is still preserved verbatim in
 * `inputSnapshot` for anything that genuinely needs it; this function only
 * feeds the *readable* half.
 */
function isInternalIdField(key: string): boolean {
  return key === "id" || key.endsWith("Id");
}

function summariseInput(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    // Nested objects are skipped rather than stringified. A discriminated target
    // like `{kind:"group",label:"Design"}` would become unreadable JSON here, and
    // the full arguments are already preserved verbatim in `input_snapshot` —
    // this field exists to be *readable*, not to be complete.
    if (typeof value === "object" && value !== null) continue;
    if (value === undefined) continue;
    if (isInternalIdField(key)) continue;
    const rendered = String(value);
    parts.push(
      `${key}=${
        rendered.length > MAX_ARG_CHARS ? `${rendered.slice(0, MAX_ARG_CHARS)}…` : rendered
      }`,
    );
  }
  return parts.length === 0 ? null : parts.join(", ");
}

/**
 * Denies anything outside the resolved `allowedTools` (layer 2 re-check),
 * then classifies whatever's left as read or write. Read tools are allowed
 * outright. A write tool is allowed only if an `"approved"`, unexpired,
 * not-yet-consumed confirmation exists for this exact sender and tool name —
 * consuming it (marking it `"consumed"`) in the same step, so one approval
 * can only ever unlock one call. Absent that, the call is denied with a
 * message instructing the model to state the action and ask the human to
 * confirm before doing anything else, and a new, awaiting-reply
 * `pending_confirmations` row is opened (ADR 0011 §5).
 */
export function buildPermissionHandler(
  deps: PermissionHandlerDeps,
): (request: PermissionRequest) => Promise<PermissionDecision> {
  return async (request: PermissionRequest): Promise<PermissionDecision> => {
    // Fail closed, explicitly, and this is not defensive boilerplate.
    //
    // This handler is the *only* thing standing between the model and the
    // Claude CLI's built-in tools. Rocky has no session-level tool restriction
    // to fall back on: `core/src/options.ts`'s `tools` field is a subagent
    // definition, never a session flag, and `claude-cli` never passes `--tools`
    // — so `Bash`, `Write` and `Edit` are present in every session and are
    // stopped by exactly one thing, the deny below for a name absent from
    // `permittedTools`.
    //
    // Every branch of `decide` touches Postgres, so a connection blip could
    // throw straight through into `transport.ts`, which would answer the CLI
    // with a `control_response` of subtype `error`. What the CLI does with that
    // is not documented and not something worth discovering during an incident.
    // So the ambiguity is removed here: any unexpected failure is a denial.
    try {
      return await decide(deps, request);
    } catch (err: unknown) {
      deps.log.error(
        { err, toolName: request.kind === "tool" ? request.toolName : null },
        "agent: permission check failed — denying, because an unavailable gate must never mean an open one",
      );
      return {
        behavior: "deny",
        message:
          "Anya could not verify permission for that just now, so she did not do it. Nothing was changed.",
      };
    }
  };
}

async function decide(
  deps: PermissionHandlerDeps,
  request: PermissionRequest,
): Promise<PermissionDecision> {
  {
    if (request.kind !== "tool") {
      return {
        behavior: "deny",
        message: `Requests of kind "${request.kind}" are not permitted in this session.`,
      };
    }

    if (!deps.permittedTools.has(request.toolName)) {
      return {
        behavior: "deny",
        message: `The tool "${request.toolName}" is not available in this session.`,
      };
    }

    const bareToolName = unqualifyMcpTool(request.toolName);
    // Which classifier applies depends on which server the tool came from
    // — falling through to Notion's classifier for an unrecognised memory
    // or archive tool name would default it to "write" (ADR 0011 §4's own
    // safe default for an *unreviewed* name), silently gating a harmless
    // read like `recall` or `roster` behind a confirmation prompt it never
    // needed.
    //
    // `Bash` is checked first and separately: it's Claude Code's own native
    // tool, not one of this codebase's qualified `mcp__server__tool` names,
    // so `mcpServerNameOf("Bash")` would otherwise fall through every
    // known-server branch below all the way to the Pipedream default.
    // Always `"write"`, unconditionally — see `identity/capabilities.ts`'s
    // `use_shell` doc comment on why this codebase doesn't attempt to parse
    // a command string into safe-read vs. destructive.
    const serverName = mcpServerNameOf(request.toolName);
    const classification =
      request.toolName === "Bash"
        ? ("write" as const)
        : serverName === MEMORY_MCP_SERVER_NAME
          ? classifyMemoryTool(bareToolName)
          : serverName === ARCHIVE_MCP_SERVER_NAME
            ? classifyArchiveTool(bareToolName)
            : serverName === RECALL_MCP_SERVER_NAME
              ? classifyRecallTool(bareToolName)
              : serverName === ROSTER_MCP_SERVER_NAME
                ? classifyRosterTool(bareToolName)
                : serverName === ROLES_MCP_SERVER_NAME
                  ? classifyRolesTool(bareToolName)
                  : serverName === CONNECTIONS_MCP_SERVER_NAME
                    ? classifyConnectionsTool(bareToolName)
                    : serverName === AUTOMATIONS_MCP_SERVER_NAME
                      ? classifyAutomationsTool(bareToolName)
                      : serverName === AUTOMATION_OUTPUT_MCP_SERVER_NAME
                        ? classifyAutomationOutputTool(bareToolName)
                        : serverName === WORKSPACE_MCP_SERVER_NAME
                          ? classifyWorkspaceTool(bareToolName)
                          : serverName === BROWSER_MCP_SERVER_NAME
                            ? classifyBrowserTool(
                                bareToolName,
                                // Unreachable in practice: `permittedTools` only
                                // ever contains a browser-server tool when the
                                // server actually mounted, which requires this to
                                // be non-null (`turn.ts` only sets it once
                                // `startBrowserToolServer` returned a handle). A
                                // thrown error here is caught by this handler's
                                // own outer try/catch and denies the call, so a
                                // safe "write" fallback costs nothing either way.
                                deps.browserAmbientScope ?? {
                                  kind: "internal" as const,
                                },
                              )
                            : await classifyPipedreamRequest(
                                deps.db,
                                request.toolName,
                                bareToolName,
                              );
    if (classification === "read" || classification === "immediate") {
      // `immediate` is mutating but ungated on purpose — see
      // `tools/memory/tool-classification.ts`. Logged rather than waved through
      // silently, so an ungated write still leaves a trace someone can audit.
      if (classification === "immediate") {
        deps.log.info(
          { toolName: bareToolName, senderJid: deps.senderJid },
          "agent: allowing an immediate (ungated) mutating tool — delay would be the harm here",
        );
      }
      return { behavior: "allow" };
    }

    if (deps.dryRun) {
      deps.log.info(
        { toolName: bareToolName, senderJid: deps.senderJid },
        "agent: dry run — denying a write-classified tool call that would otherwise have been attempted",
      );
      return {
        behavior: "deny",
        message: `Dry run: would have attempted "${bareToolName}", but writes are disabled while ANYA_DRY_RUN is on.`,
      };
    }

    const description = describeAction(request);

    // Deterministic pre-approval, decided by an operator ahead of time — see
    // `write-allowlist.ts`'s own header for what can and, deliberately,
    // cannot ever be a rule here (never `share`/roles/connections). Checked
    // before the open-approval and repeat-approval scans below: narrower and
    // faster, and it never needs to touch `pending_confirmations` history at
    // all for the common case of "this was never a match to begin with"
    // (`config.writeAllowlist.enabled` is `false` by default, so this is a
    // no-op on every deployment that hasn't opted in).
    const allowlistReason = checkWriteAllowlist(
      deps.writeAllowlist,
      { log: deps.log },
      serverName,
      bareToolName,
      request.input,
      deps.workspaceAmbientScope,
    );
    if (allowlistReason !== null) {
      await recordAutoApprovedConfirmation(deps.db, deps.clock, {
        contactJid: deps.senderJid,
        chatId: deps.chatId,
        toolName: request.toolName,
        description: `${description} — pre-approved by write-allowlist rule (${allowlistReason})`,
        inputSnapshot: request.input,
      });
      deps.log.info(
        { toolName: bareToolName, senderJid: deps.senderJid, allowlistReason },
        "agent: auto-allowed a write-classified call via the write-allowlist, no confirmation asked",
      );
      return { behavior: "allow" };
    }

    const approved = await loadApprovedConfirmation(
      deps.db,
      deps.clock,
      deps.senderJid,
      deps.chatId,
      request.toolName,
    );
    if (approved) {
      // An approval only ever covers the exact action it was raised for —
      // never "any call to this tool name." Each turn is a fresh session
      // with no persisted state (ADR 0011 §1), so the model reconstructs a
      // confirmed write's arguments from chat history rather than replaying
      // anything stored; a real live rehearsal (2026-08-14, plan 0006)
      // showed it reconstruct a wrong id that way and nothing here caught
      // it before this check existed. Comparing against `inputSnapshot` is
      // what actually ties the executed call back to the one a human
      // reviewed, rather than trusting the model reconstructed it faithfully.
      if (!inputsMatch(request.input, approved.inputSnapshot)) {
        deps.log.warn(
          { toolName: bareToolName, senderJid: deps.senderJid },
          "agent: a confirmed write's arguments didn't match what was reviewed — asking again rather than allowing it through",
        );
        // "mismatched", not "consumed" — this approval already served its
        // one purpose (being checked against a real attempt) and must not
        // remain sitting there usable by some later, still-different call,
        // but the reviewed action was never actually executed. Marking it
        // "consumed" here used to be this codebase's only option (no
        // `approved → expired` transition existed), and it was a real bug:
        // `confirmation.ts`'s repeat-approval check reads a "consumed" row
        // as proof an action genuinely ran, so a later call using the
        // *original*, correctly-reviewed arguments would have wrongly
        // skipped confirmation for something that, in fact, had never once
        // actually executed. See `confirmationResolutionEnum`'s own doc
        // comment (`db/schema.ts`) for the full history.
        await resolveConfirmation(deps.db, deps.clock, approved.id, "mismatched");
      } else {
        // Only allow if *this* call is the one that consumed the approval.
        // The load and the consume are two statements with an await between
        // them, and one sender can have two turns in flight at once
        // (`handle-message.ts` dispatches each message detached), so without
        // the guarded update both could read the same approved row and both
        // proceed — one human "yes", two real writes. `resolveConfirmation`
        // returns false for the loser, which falls through to asking again.
        const consumed = await resolveConfirmation(deps.db, deps.clock, approved.id, "consumed");
        if (consumed) {
          deps.log.info(
            { toolName: bareToolName, senderJid: deps.senderJid },
            "agent: consumed an approved write-confirmation, allowing the call",
          );
          return { behavior: "allow" };
        }
      }
    }

    // A repeat of an action this exact contact already approved, in this
    // exact chat, for this exact tool — see `confirmation.ts`'s own header
    // note (2026-08-22) for the real report this closes. Scanned
    // most-recent-first; the first row whose arguments structurally match
    // this call decides the outcome, so a later "no" (or an unanswered,
    // expired ask) for the identical action always wins over an older
    // "yes" — this never overrides a real decline, it only skips re-asking
    // a question that was already answered "yes" and never answered
    // differently since.
    const recentHistory = await loadRecentResolvedConfirmations(
      deps.db,
      deps.senderJid,
      deps.chatId,
      request.toolName,
    );
    const lastIdenticalAttempt = recentHistory.find((row) =>
      inputsMatch(request.input, row.inputSnapshot),
    );
    // "auto_allowed" counts exactly like "consumed" here — a second identical
    // call auto-allows off a human's real "consumed" yes and writes its own
    // row as "auto_allowed" (see `confirmation.ts`'s header on why that's a
    // distinct label, not a distinct meaning); a third, fourth, ... repeat
    // must keep recognising that row as proof the action already ran, or the
    // chain silently breaks the moment the audit label changes rather than
    // the moment the human's actual decision would justify it.
    if (
      lastIdenticalAttempt?.resolvedAs === "consumed" ||
      lastIdenticalAttempt?.resolvedAs === "auto_allowed"
    ) {
      await recordAutoApprovedConfirmation(deps.db, deps.clock, {
        contactJid: deps.senderJid,
        chatId: deps.chatId,
        toolName: request.toolName,
        description,
        inputSnapshot: request.input,
      });
      deps.log.info(
        {
          toolName: bareToolName,
          senderJid: deps.senderJid,
          priorConfirmationId: lastIdenticalAttempt.id,
        },
        "agent: auto-approved a repeat of an already-approved identical action, no re-ask",
      );
      return { behavior: "allow" };
    }

    await createPendingConfirmation(deps.db, deps.clock, {
      contactJid: deps.senderJid,
      chatId: deps.chatId,
      // Qualified, not `bareToolName` — plan 0003 §5 edge case 6: two
      // Pipedream connections (even two of the same app) can share a bare
      // tool name, and keying on the bare name would let an approval meant
      // for one silently unlock the other.
      toolName: request.toolName,
      description,
      inputSnapshot: request.input,
    });
    deps.log.info(
      {
        toolName: bareToolName,
        senderJid: deps.senderJid,
        chatId: deps.chatId,
      },
      "agent: opened a new write-confirmation, awaiting the human's reply",
    );

    return {
      behavior: "deny",
      // `description` comes from the MCP server's own `PermissionRequest`, so
      // it can carry text this codebase never wrote — a Notion page title,
      // say. Quoted rather than dropped straight into the instruction
      // sentence, for the same reason every other externally-sourced string
      // in a prompt is (`untrusted.ts`).
      message:
        `This action requires explicit confirmation first. Before attempting it again, ` +
        `state exactly what you are about to do in your reply to the person and ask them ` +
        `to confirm — do not retry this tool call until they say yes in a later message. ` +
        `The action, as a quoted description: "${quoted(description)}"`,
    };
  }
}

/**
 * Classifies a tool that came from a Pipedream server — the "unrecognised
 * server" branch above, generalised from Notion's single hardcoded fallback
 * to a per-connection lookup, since which app (and therefore which cached
 * classification) applies depends on *which connection* the tool's server
 * name encodes.
 *
 * Fails closed to `"write"` at every step, matching ADR 0011 §4's posture for
 * an unreviewed tool: a connection the database no longer has a row for
 * (revoked, or a stale `permittedTools` entry from before a revoke), or a
 * tool with no cached annotation, both resolve to the safe default rather
 * than throwing — a thrown error here is already caught by
 * `buildPermissionHandler`'s outer try/catch and denies the call, so this
 * "soft" fallback exists only to avoid an unnecessary confirmation prompt
 * when the answer is knowable, not to avoid the deny path.
 */
async function classifyPipedreamRequest(
  db: Db,
  qualifiedName: string,
  bareToolName: string,
): Promise<"read" | "write"> {
  const connectionId = pipedreamConnectionIdOf(qualifiedName);
  if (connectionId === null) return "write";

  const [connection] = await db
    .select({ appSlug: pipedreamConnections.appSlug })
    .from(pipedreamConnections)
    .where(eq(pipedreamConnections.id, connectionId));
  if (!connection) return "write";

  const cached = await loadCachedTool(db, connection.appSlug, bareToolName);
  return classifyPipedreamTool(connection.appSlug, bareToolName, cached);
}
