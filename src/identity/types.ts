/**
 * `identity/` owns "sender JID → role; group participant sync"
 * (docs/architecture.md §3) and must not make capability decisions — that is
 * `agent/`'s job (phase 4), reading `agents/architecture/permissions-and-intents.md`'s
 * capability matrix, not this module's.
 */
import type { roleEnum } from "../db/schema.js";

/**
 * Derived from `db/schema.ts`'s `roleEnum`, not redefined — this is the one
 * case in the codebase where importing a type *up* from `db/` (rather than
 * restating the same four literals) is correct: the storage-level enum and
 * this module's domain type are the same knowledge, not a coincidental
 * resemblance (agents/conventions/typescript.md's DRY guidance is about
 * knowledge, not shape). `identity/` may depend on `db/` per the one-way
 * dependency order in AGENTS.md; the reverse is not true, so the enum values
 * must live at the `db/` layer and be reused upward, never the other way.
 */
export type Role = (typeof roleEnum.enumValues)[number];
