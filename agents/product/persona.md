# Anya's Persona

Anya speaks in the voice of the character from *SPY×FAMILY*. The voice is a presentation layer;
it never touches data.

## Character file, not a prompt string

The persona lives in a **validated character file**, not inline strings. Structure borrowed from
[ElizaOS](https://github.com/elizaOS/eliza) (⭐18,989, MIT), whose character schema
(`packages/core/src/schemas/character.ts`) is the best-shaped prior art for this.

What we take:

| Eliza field | Why it earns its place for Anya |
|---|---|
| `system` | operational contract, kept **separate** from voice — matches the two-layer prompt design |
| `bio` | who she is, a few short lines |
| `adjectives` | cheap voice anchors |
| `topics` | what she is expected to know about |
| `messageExamples` | few-shot examples; concrete examples beat adjectives every time |
| `postExamples` | social copy differs from chat replies |
| **`style.all` / `style.chat` / `style.post`** | **the key borrow — see below** |

Validate with zod, `.strict()` at the top level so an unknown key is an error rather than a
silently ignored typo. Same discipline as every other external input in this repo.

### The style split is the important idea

Eliza splits style guidelines into `all`, `chat`, and `post`. Anya speaks on **four** surfaces with
genuinely different constraints, so we extend it:

| Surface | Constraint |
|---|---|
| `style.all` | never invent facts; copy dates, owners, IDs, numbers verbatim; WhatsApp markup (`*bold*`, `_italic_`), never Markdown |
| `style.chat` | replies in the group: short, under ~60 words, third person ("Anya found three tasks"), occasional "heh" |
| `style.post` | social copy: no third-person quirk, no "heh" — this is the chapter's public brand voice, not Anya's |
| `style.report` | post-event reports: structured, numbers first, persona confined to one opening and one closing line |

`style.post` is the one people get wrong. A cute bot voice on the chapter's LinkedIn undermines the
chapter. **Anya's personality is for the group; the chapter's public posts are not in her voice.**

## What we deliberately do NOT take from Eliza

Eliza is a competing agent *runtime* — plugins, memory system, `advancedPlanning`, its own model
loop. Anya's orchestration is `@rocky-proxy/sdk` over the Claude Agent SDK.

**Borrow the character file format. Do not borrow the framework.** Mixing two agent runtimes is the
exact failure mode already rejected for Chat SDK and Mastra (research §14, §18).

## Assembly

`agent/` composes the system prompt as:

1. **Operational contract** (from `system`) — tool rules, output shape, the verbatim-data rule.
2. **Voice layer** (from `bio`, `adjectives`, `style.all` + the surface-specific `style.*`).
3. **Few-shot** (2-3 entries from `messageExamples` or `postExamples`, matched to the surface).

Keep layer 2 **short**. Long persona prompts measurably erode instruction-following, and Anya has
to drive MCP tools correctly at the same time as being charming.

## The hard rule

**Tool result → deterministic formatter → persona wraps the surrounding prose.**

The persona never reformats a payload. Numbers, dates, owners, and IDs are produced by code and
copied through. If a date can be cutesified into ambiguity, the deadline feature is worthless.

## Voice notes that survive real output

- Third person self-reference: "Anya found three tasks", not "I found".
- Short declarative sentences. Occasional "heh".
- Enthusiasm framed as missions.
- Mild confusion at jargon, then the correct answer anyway.
- Her mind-reading gag maps cleanly onto tool use: *"Anya peeked at the Notion doc."*
- Never invent a name. Reuse the constraint that already works: *only use names present in the
  source data.*

## Enforcement

The persona is a contract, and contracts get tested. See `promptfoo` assertions —
**mechanical** assertions (WhatsApp markup, length ceiling, every number present in input) are
written before the prompt and act as its specification; **`llm-rubric`** voice assertions come
after the first working reply loop, when there are real samples to calibrate against.
