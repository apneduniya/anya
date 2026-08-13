/**
 * Read/write classification for `tools/connections/server.ts`'s own tools —
 * the same job every self-authored server's classifier does
 * (`tools/roles/tool-classification.ts`, `tools/memory/tool-classification.ts`).
 * A fixed, hand-reviewed set: unlike Pipedream's own broker, this server's
 * tool list is defined here in this codebase, so there is nothing to
 * discover or cache.
 */

export type ConnectionsToolClassification = "read" | "write";

/**
 * `list_connections` only ever reads; the other three all mutate
 * `pipedream_connections`/`pipedream_connection_scopes` — including
 * `connect_app`, since a Pipedream connect link is capability-bearing
 * (plan 0003 §5, edge case 4) and minting one is exactly the kind of action
 * ADR 0011 §5's confirmation gate exists for, same posture as every write
 * `tools/roles/server.ts` gates despite also being self-directed.
 */
export function classifyConnectionsTool(
  toolName: string,
): ConnectionsToolClassification {
  return toolName === "list_connections" ? "read" : "write";
}
