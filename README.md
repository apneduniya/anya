# Anya

A WhatsApp-native operations agent for a GDG chapter.

Anya sits in the chapter's WhatsApp group and does four things:

1. **Coordinates** — answers "who's doing what, by when" from the chapter's Notion doc.
2. **Publishes** — posts event content to LinkedIn, X, and Instagram.
3. **Listens** — tracks who mentioned, tagged, or talked about the event across those
   platforms, including who tagged *someone else* instead of the chapter.
4. **Reports, unprompted** — post-event recaps, deadline warnings, and anomaly alerts, driven
   by explicit rules rather than by being asked.

She speaks in the voice of Anya from *SPY×FAMILY*. That is a presentation layer; the numbers
underneath are never paraphrased.

> **Status: greenfield.** Only docs exist so far. Architecture is under discussion —
> see [`docs/architecture.md`](docs/architecture.md).

## Repository Layout

| Path | Contents |
|---|---|
| [`docs/`](docs/) | Human docs — research, architecture, decision records |
| [`agents/`](agents/) | Agent-facing repo guidance |
| [`AGENTS.md`](AGENTS.md) | Agent entry point |
| `CLAUDE.md` | Pointer to `AGENTS.md` |

## Start Here

- **Understanding the constraints** → [`docs/research/platform-research.md`](docs/research/platform-research.md).
  26 sections of verified research: what each platform actually permits, what each service
  actually costs, and which obvious-looking options are dead ends. Every cost and capability
  claim in this project traces back to it with a source.
- **Understanding the design** → [`docs/architecture.md`](docs/architecture.md).
- **Working on the code as an agent** → [`AGENTS.md`](AGENTS.md).

## The Shape of It

```
        WhatsApp group (GDG chapter)
                  │  zaileys
                  ▼
        ┌──────────────────────┐
        │   @rocky-proxy/sdk   │  ← orchestration
        │  (Claude Agent SDK)  │     per-role session scoping
        └──┬────────────┬──────┘
           │ MCP        │ local tools
           ▼            ▼
      Notion MCP   publish / listen adapters
           ▲
           │  croner + rule registry  ← the clock that makes her proactive
```

## Cost

Roughly **$3–12/month** in infrastructure and third-party services, excluding model usage.
Full breakdown in research §24–26.
