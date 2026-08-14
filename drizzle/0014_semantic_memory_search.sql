-- ADR 0014. Hand-written: drizzle-kit does not model extensions.
--
-- 512 dimensions rather than text-embedding-3-small's default 1,536, via the
-- model's documented Matryoshka truncation. At 1,536 a vector is ~6 KB, so
-- 10,000 memories would spend ~12% of Neon's free-plan 0.5 GB quota on what is
-- only a derived cache of `content`.
CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN IF NOT EXISTS "embedding" vector(512);--> statement-breakpoint
-- HNSW on cosine distance, matching the `<=>` operator recall uses.
--
-- Deliberately no backfill in this migration. Every existing row keeps a NULL
-- embedding and recall treats NULL as "no vector signal", so nothing regresses
-- — those rows stay findable by full-text and trigram exactly as before.
-- Backfilling requires an API key and a network call per row, which is a
-- script's job (and re-runnable), not a migration's.
CREATE INDEX IF NOT EXISTS "memories_embedding_cosine_idx"
  ON "memories" USING hnsw ("embedding" vector_cosine_ops);
