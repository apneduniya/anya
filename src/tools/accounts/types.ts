/**
 * The `McpAccountSource` port (plan 0005 Phase 6, PR1) — "an account,
 * scoped, for an app," never a vendor's own request shape. `tools/
 * pipedream/account-source.ts` is the one real adapter today; rule 11
 * ("no vendor type crosses a module boundary... adding a vendor is a new
 * directory plus one line at the composition root") is what this closes.
 *
 * **Verified gap this port fixes**: before it, `agent/capabilities.ts` (a
 * module with no other reason to know about any specific vendor) directly
 * imported and called Pipedream-specific functions —
 * `classifyPipedreamTool`, `resolveConnectionScope`,
 * `buildPipedreamMcpServerConfig` — to compute a turn's tool surface. If
 * Pipedream were ever replaced, every one of those call sites would need
 * to change. Now only `src/index.ts` (the composition root, per AGENTS.md:
 * "the only place a vendor is selected") constructs the one real adapter;
 * `agent/turn.ts` only ever calls this port.
 *
 * **Deliberately narrow — the read side only.** This port covers exactly
 * "resolve this organization's connected accounts into this turn's tool
 * surface." `tools/connections/server.ts`'s own connect/list/revoke/
 * set-scope flow (a human managing their own connections) stays a direct,
 * Pipedream-aware tool server on purpose: it *is* Pipedream's own
 * connect-flow UI, the same way `tools/pipedream/client.ts` is already
 * allowed to know real Pipedream API shapes. Abstracting that too would be
 * a rewrite in search of a problem nobody has yet — a second real
 * MCP-account vendor would still need its own connect-flow tool server
 * regardless of this port's existence.
 */
import type { McpServerConfig } from "@rocky-proxy/sdk";
import type { Db } from "../../db/index.js";
import type { Asker, TurnScope } from "../../scope/types.js";

export interface SessionToolConfig {
  readonly mcpServers: Record<string, McpServerConfig>;
  /**
   * Every tool this session may use *at all* — reads and writes both. This is
   * ADR 0011 §3 layer 2, and it is what `permissions.ts` re-checks: a tool
   * absent from here is denied outright, never merely questioned.
   */
  readonly permittedTools: readonly string[];
  /**
   * The subset handed to the SDK as its own `allowedTools`: **read-classified
   * tools only**.
   *
   * The split is not a refinement, it fixes a hole. `--allowedTools` means
   * *pre-approved* to the Claude CLI, so a tool listed there never produces a
   * `can_use_tool` control request (`vendor/rocky-proxy/claude-cli/src/
   * options.ts:50` builds the flag; `transport.ts:189` is where the handler
   * would otherwise be invoked). Layer 2 therefore does not compose with layer
   * 3 — it *suppresses* it. Every write tool listed in `allowedTools` ran with
   * no confirmation at all.
   *
   * Caught by walking a real share through `pnpm mock:whatsapp`: the grant row
   * landed in `scope_grants` while `pending_confirmations` stayed empty. No test
   * could have found it — `permissions.live.test.ts` calls the handler directly,
   * so it proves the handler's logic and says nothing about whether the handler
   * is ever *reached*.
   *
   * So writes are deliberately left out of the SDK's list. With
   * `permissionMode: "default"` an unlisted tool is neither pre-approved nor
   * blocked: the CLI asks, `onPermission` answers, and the gate runs.
   */
  readonly preApprovedTools: readonly string[];
}

export interface McpAccountSource {
  /**
   * Resolves every account this organization has connected into this
   * turn's own tool surface — server omission (layer 1) and the
   * permitted/pre-approved split (layer 2), ADR 0011 §3 — already
   * classified and scope-checked against `asker`/`turn` by the time this
   * returns. Degrades to an empty `SessionToolConfig` on any failure to
   * reach the underlying vendor, never throws — a third-party outage must
   * not take down the rest of the turn (plan 0003 §5, edge case 13).
   */
  resolveSessionTools(
    db: Db,
    organizationId: string,
    asker: Asker,
    turn: TurnScope,
  ): Promise<SessionToolConfig>;
}
