#!/usr/bin/env node
/**
 * Backfills `memories.embedding` for rows that have none (ADR 0014).
 *
 * Deliberately a script rather than part of migration 0014: embedding needs an
 * API key and one network call per row, neither of which belongs in a
 * migration that must run identically on every environment. Re-runnable by
 * construction — it only ever selects rows where `embedding IS NULL`, so an
 * interrupted run resumes and a completed run is a no-op.
 *
 * Usage: `pnpm backfill:embeddings`
 *
 * Safe to skip entirely. A NULL embedding means "no vector signal", so
 * un-embedded rows stay findable by full-text and trigram exactly as before —
 * this improves recall on old rows, it does not repair anything broken.
 */
import { isNull, sql } from "drizzle-orm";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import { memories } from "../src/db/schema.js";
import { createOpenAiEmbedder } from "../src/embeddings/index.js";
import { createLogger } from "../src/lib/index.js";

const config = loadConfig();
const log = createLogger({ level: config.logLevel, pretty: true });

if (config.model.openaiApiKey.length === 0) {
  log.error(
    "OPENAI_API_KEY is not set — nothing to backfill with. Recall continues on full-text and trigram.",
  );
  process.exit(1);
}

const handle = await connect(config.databaseUrl);
const embedder = createOpenAiEmbedder(
  { apiKey: config.model.openaiApiKey },
  { log },
);

try {
  const pending = await handle.db
    .select({ id: memories.id, content: memories.content })
    .from(memories)
    .where(isNull(memories.embedding));

  log.info({ count: pending.length }, "backfill: rows without an embedding");

  let embedded = 0;
  let skipped = 0;
  for (const row of pending) {
    const vector = await embedder.embed(row.content);
    if (vector === null) {
      // Left NULL rather than retried here: the row is still fully usable, and
      // a re-run picks it up. Failing the whole pass over one row would make
      // this less re-runnable, not more.
      skipped++;
      continue;
    }
    await handle.db
      .update(memories)
      .set({ embedding: [...vector] })
      .where(sql`${memories.id} = ${row.id}`);
    embedded++;
  }

  log.info({ embedded, skipped }, "backfill: done");
} finally {
  await handle.close();
}
