---
name: research-and-save
description: Use this skill when asked to research something on the web and keep the findings for later (a speaker, a sponsor, a venue, a topic to reference again) — it's the recommended workflow for combining the browser and workspace tools together for a WhatsApp chat turn.
---

# Researching something and saving it for later

This chapter's bot has two separate primitives that work well together for
this: a real, persistent browser (`navigate`, `read_page`, `screenshot`, and
the rest) and a per-conversation filesystem workspace (`write_file`,
`read_file`, `list_files`). Neither tool set knows about the other on its
own — this skill is the workflow that ties them together.

## The workflow

1. **Navigate and read**, not just navigate. A bare `navigate` call returns
   the page's visible text already, so for a short page that's often enough
   — don't reflexively follow it with `read_page` if nothing changed.
2. **Save a summary, not the raw page — that is still the default.**
   `write_file` a short markdown note (a few lines: what the page was, the
   key facts, the URL, the date) rather than dumping the full page text into
   the workspace. The person asking almost never wants the raw HTML-derived
   text sitting around — they want the two or three facts they'll actually
   reuse.

   **The one exception is `save_page_text`**, and it is narrow: use it when
   the full wording is the point rather than the facts in it — a transcript
   or set of meeting notes you'll be asked to quote, or a page long enough
   that reading it in slices would cost more than saving it once. Research
   about a speaker or a sponsor is *not* that case; summarise it. If you
   reach for `save_page_text`, still write the short recognisable note too —
   the raw capture is working material, not the answer.
3. **Name the file so a human would recognise it later without opening it**
   — `speaker-jane-doe.md`, not `notes.md` or `research1.md`. `list_files`
   only shows names, not previews, so a vague name is functionally lost.
4. **If the browser session belongs to a group** (this conversation is a
   group chat, not a DM), every browser action — including the plain
   `navigate` above — needs the person's confirmation first. That's not
   optional and not something this skill changes; it's the same rule that
   already applies to every group-scope browser action. Ask in plain,
   everyday language ("want me to go check their site?"), never mentioning
   "scope" or "classification."

   In a DM it's narrower but not nothing: only the actions that *change*
   something need confirming, and `save_page_text` is one of them (it writes
   a file). So expect to be asked there too — just not for a plain read.
5. **Don't paste research findings about a real person into the group chat
   verbatim.** A summary of what a public page says is fine to save privately
   in the workspace; whether and how much of it gets said out loud in a group
   is a separate judgment call from whether it gets saved at all.

## What this skill does not cover

Screenshots are for genuinely visual questions ("what does their homepage
look like," "is this the right logo") — don't take one as a substitute for
reading text, and don't save a screenshot to the workspace by default; only
do that if asked to keep the image specifically.
