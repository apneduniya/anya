#!/usr/bin/env node
/**
 * Seeds a deliberately **adversarial** memory corpus for retrieval testing.
 *
 * Not a happy-path fixture. The rows are chosen to be confusable with each
 * other in the specific ways that turn retrieval into wrong answers:
 *
 * - Same topic, **different person** (Priya's dairy vs Rahul's peanuts) — the
 *   failure mode where an answer is fluent, sourced, and about the wrong human.
 * - Same topic, **different role** (Priya books the venue, Vikram does
 *   catering) — "who is handling food" must not reach a vegetarianism row.
 * - **Adjacent vocabulary** (catering / dietary / vegetarian appear across three
 *   unrelated rows).
 * - A row that previously produced a measured false positive (hackathon
 *   ticket pricing against venue booking, cosine 0.655).
 *
 * Idempotent: clears its own marker rows first, so it can be re-run while
 * tuning without accumulating duplicates.
 *
 * Usage: `pnpm seed:retrieval-corpus`
 */
import { eq, like } from "drizzle-orm";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import { memories, messages } from "../src/db/schema.js";
import { createOpenAiEmbedder } from "../src/embeddings/index.js";
import { createLogger, systemClock } from "../src/lib/index.js";
import { toJid } from "../src/transport/jid.js";
import type { Jid } from "../src/transport/types.js";
import {
  MOCK_GROUP_JID,
  mockContacts,
  seedMockEnvironment,
} from "../src/transport/mock/fixtures.js";

const MARKER = "[retrieval-corpus]";

const config = loadConfig();
const log = createLogger({ level: "warn", pretty: false });
const handle = await connect(config.databaseUrl);
await seedMockEnvironment(handle.db);

const people = mockContacts();
const jids = people.map((p) => toJid(p.jid));

/** Fixed cast positions from `fixtures.ts`. A short cast is a bug in the
 * fixture, so it throws here rather than being papered over — the corpus is
 * meaningless if two of these rows land on the same person. */
function castMember(index: number): Jid {
  const jid = jids[index];
  if (!jid) throw new Error(`mock cast is missing position ${index}`);
  return jid;
}

const priya = castMember(0);
const rahul = castMember(1);
const ananya = castMember(2);
const vikram = castMember(3);
const sara = castMember(4);

const embedder =
  config.model.openaiApiKey.length > 0
    ? createOpenAiEmbedder({ apiKey: config.model.openaiApiKey }, { log })
    : null;

/** subject, kind, content */
const CORPUS: readonly [
  string,
  "preference" | "commitment" | "fact",
  string,
][] = [
  [priya, "preference", "Priya is vegetarian and avoids dairy"],
  [rahul, "preference", "Rahul is allergic to peanuts"],
  [
    ananya,
    "preference",
    "Ananya prefers vegetarian catering at chapter events",
  ],
  [
    priya,
    "commitment",
    "Priya is handling the venue booking for the December meetup",
  ],
  [vikram, "commitment", "Vikram is handling catering for the December meetup"],
  [sara, "commitment", "Sara is booking the AV and sound equipment"],
  [rahul, "preference", "Rahul prefers async written updates over calls"],
  [priya, "preference", "Priya prefers morning meetings before 11am"],
  [ananya, "fact", "The Design Guild picked lavender as the poster palette"],
  [vikram, "fact", "Ticket price for the hackathon is set at 200 rupees"],
];

// Clean up a previous run: memories first (FK), then their source messages.
const prior = await handle.db
  .select({ id: messages.id })
  .from(messages)
  .where(like(messages.body, `${MARKER}%`));
for (const m of prior) {
  await handle.db.delete(memories).where(eq(memories.sourceMessageId, m.id));
  await handle.db.delete(messages).where(eq(messages.id, m.id));
}
log.warn({ removed: prior.length }, "cleared previous corpus rows");

let embedded = 0;
for (const [subject, kind, content] of CORPUS) {
  const [src] = await handle.db
    .insert(messages)
    .values({
      providerMessageId: `corpus-${Math.random().toString(36).slice(2, 10)}`,
      chatId: MOCK_GROUP_JID,
      isGroup: true,
      senderJid: subject,
      body: `${MARKER} ${content}`,
      sentAt: systemClock(),
      sourceVendor: "mock",
      kind: "text",
    })
    .returning({ id: messages.id });
  if (!src) throw new Error("insert returned no source message row");
  const srcId = src.id;

  const vector = embedder ? await embedder.embed(content) : null;
  if (vector) embedded++;

  await handle.db.insert(memories).values({
    subjectJid: subject,
    scope: "group",
    scopeGroupJid: toJid(MOCK_GROUP_JID),
    kind,
    content,
    sourceMessageId: srcId,
    authoredByJid: subject,
    observedAt: systemClock(),
    embedding: vector ? [...vector] : null,
  });
}

process.stdout.write(
  `seeded ${CORPUS.length} adversarial rows (${embedded} embedded)\n`,
);
await handle.close();
