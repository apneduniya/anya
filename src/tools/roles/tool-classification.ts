/**
 * All three tools in `tools/roles/server.ts` mutate `role_grants` or
 * `directory_profiles`, and every one of them is write-classified — there is
 * no read tool in this server at all today, so unlike the other
 * self-authored classifiers there is no explicit read list to maintain: the
 * default *is* the only case.
 */
export type RolesToolClassification = "write";

export function classifyRolesTool(_toolName: string): RolesToolClassification {
  return "write";
}
