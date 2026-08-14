-- Hand-written (plan 0002 §2): drizzle-kit does not model extensions, and
-- `memories`/`messages` recall is now full-text OR trigram.
--
-- pg_trgm buys misspelling and partial-word tolerance that stemming cannot
-- reach. Measured on Neon (PostgreSQL 18.4, pg_trgm 1.6, 2026-08-12): the typo
-- "vegitarian" scores 0.571 word-similarity against "Priya is vegetarian and
-- avoids dairy", which full-text misses entirely.
--
-- It is explicitly NOT semantic search: "dietary preferences" scores 0.125
-- against that same row and "food restrictions" scores 0.000. Synonyms need
-- embeddings and a vector column — a separate, ADR-level decision.
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
-- GIN trigram indexes. Recall's own predicate uses an explicit
-- word_similarity() comparison rather than the `<%` operator (whose threshold
-- comes from a session GUC a connection pool could change), so these do not
-- accelerate that specific call today — they are here for the operator form
-- and for `similarity()` ordering, and cost little at chapter scale.
CREATE INDEX IF NOT EXISTS "memories_content_trgm_idx" ON "memories" USING gin ("content" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "messages_body_trgm_idx" ON "messages" USING gin ("body" gin_trgm_ops);
