# Anya Viewer

A local, read-only web UI over Anya's own database: every stored chat, rendered like WhatsApp
(text, images, video, audio, documents, stickers, retracted messages), alongside what Anya
actually knows — her memory records, both scoped to the open chat and for any individual person.

It answers "what is Anya seeing" the same way `agent/context.ts` builds it, from the same tables
— never a guess, never a second copy of the data.

**Read-only.** This app has no write endpoints at all — it cannot send a message, create an
automation, or change anything. It exists purely to look.

## Why this is its own project, not part of the main app

See `docs/decisions/0020-chat-memory-viewer.md`. Short version: ADR 0001 named "a web dashboard"
as the specific trigger for treating something as a second deployable, and named this one
directly. This lives in `viewer/` with its own `package.json` and its own `pnpm install` —
completely decoupled from the root project's dependency graph and build — while still reusing
`src/db/schema.ts` and `src/attachments/r2.ts` directly (plain relative imports; there is no
publish boundary between a sibling deployable and its own repo) rather than hand-duplicating
either.

## Before you run this anywhere

- **Local only.** The API server binds to `127.0.0.1` and nothing else, on purpose — there is no
  authentication of any kind, and it serves real private chat content and PII straight out of the
  database on request. Never change the bind address, never put this behind a public URL, never
  deploy it anywhere but your own machine.
- **It needs at least one database.** Point it at the real one to browse real history, or at the
  mock one (`pnpm sync:mock-db` from the repo root — see that script's own header) to browse
  safely. The banner at the top of the page always says which one you're looking at, in a loud,
  impossible-to-miss color — this exists specifically because mock and real data being visually
  indistinguishable is exactly what caused a real incident (see `scripts/sync-mock-db.ts`'s
  header). You can switch between them live in the UI if both are configured.

## Setup

```
cd viewer
pnpm install
cp .env.example .env
# fill in DATABASE_URL and/or MOCK_DATABASE_URL, and (optionally) the R2_* vars
# for attachment content
pnpm dev
```

`pnpm dev` starts both the API server (`http://127.0.0.1:4780`) and the frontend
(`http://127.0.0.1:4781`, proxying `/api` to the server) together. Open the frontend URL.

## What you'll see

- **Sidebar** — every chat (group or DM) this database has any message for, searchable, sorted by
  most recent activity, with a live message count. Deliberately not limited to configured
  `chapter_groups` — a message from a group Anya was later removed from configuration for is still
  shown, because the point of this tool is to see everything actually stored.
- **Thread** — messages rendered like WhatsApp: Anya's own messages on the right, everyone else's
  on the left with their name shown (click it to open their full memory record), inline images/
  video/audio, a document card for anything else, and a distinct visual treatment for a retracted
  message (shown alongside what it originally said — see `messages.retractedAt`'s own doc comment
  on why the record keeps it).
- **Memory panel** — every memory relevant to the open chat: group-scoped facts for a group, or
  the other person's own private memories for a DM. Toggle it off if you just want the chat.
- **Person overlay** — click any sender's name to see literally everything Anya has stored about
  them, every scope (including `organisers`/`internal` rows a real chat turn might withhold from a
  given asker — this is an operator tool with no asker context, so it shows everything and labels
  each row's scope so you always know what tier of visibility you're looking at), their directory
  profile, bio, and socials.

## What this deliberately doesn't do

- No write path of any kind.
- No auth — see "before you run this" above for why that's fine here and would not be anywhere
  else.
- Doesn't scope by organization for chats/messages — `messages` isn't organization-scoped in the
  schema (a deployment normally holds exactly one organization anyway, ADR 0008), so every stored
  chat shows regardless of which org (if any) its participants belong to.
