<h1 align="center">Anya 🥜</h1>

<p align="center">The teammate in your <b>club's WhatsApp group</b> who never forgets <b>who's doing what, by when</b> 📋</p>

<div align="center">

[![Pull requests welcome](https://img.shields.io/badge/PRs-welcome-1a7f37?style=for-the-badge&logo=github&logoColor=white)](https://github.com/apneduniya/anya/pulls)
[![WhatsApp](https://img.shields.io/badge/Lives_in-WhatsApp-25D366?style=for-the-badge&logo=whatsapp&logoColor=white)](src/transport)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](src)
[![Tests](https://img.shields.io/badge/Tests-847-1a7f37?style=for-the-badge&logo=vitest&logoColor=white)](src)
[![MIT licence](https://img.shields.io/badge/Licence-MIT-E8590C?style=for-the-badge)](LICENSE)

</div>

<p align="center"><i>Built for a Google Developer Group chapter. She talks like a certain telepathic child, but she never makes up a date.</i></p>

## 📙 Features

- 📋 **Knows the plan**: answers from your Notion, with names and dates copied exactly.
- 🔌 **Uses your apps**: Gmail, Calendar, LinkedIn and more, connected through [Pipedream](https://pipedream.com).
- ✋ **Asks before she writes**: nothing is sent or changed until someone allowed to says yes.
- ⏰ **Does the boring part on time**: set up an automation once and she runs it on schedule.
- 🧠 **Remembers**, and knows who told her.
- 🤫 **Knows when to stay quiet**: she speaks when spoken to, not on every message.
- 👥 **Roles**: a volunteer and a lead can ask for different things.
- 🖼️ **Reads images, sends stickers.** Of course she does.

## 🧠 How it works

```mermaid
flowchart TB
    A[WhatsApp message] --> B{Is it for Anya?}
    B -->|No| C[Stay quiet]
    B -->|Yes| D[Who is asking, and what may they do?]
    D --> E[AI session with only those tools]
    E --> F{Changes something?}
    F -->|No| G[Reply]
    F -->|Yes| H[Ask first] --> G
    I[Schedule] --> E
```

- **Code decides when to speak.** The AI only picks the words.
- **A tool she isn't allowed to use isn't there.** Permission isn't a polite request in a prompt.
- **Personality never touches facts.** Dates, owners and numbers are copied as they are.

More in [the full picture](docs/OVERVIEW.md), [the architecture](docs/architecture.md) and [the decisions](docs/decisions).

## 🚀 Quick Start

**You need:** Node.js 24, [pnpm](https://pnpm.io), and a Postgres database.

1. Clone, install and test.

```bash
git clone https://github.com/apneduniya/anya.git
cd anya
pnpm install
pnpm test
```

2. Copy the settings and fill in what you need. Every line is explained in the file.

```bash
cp .env.example .env
```

3. Start her, then scan the QR code with the WhatsApp number she should use.

```bash
make start
```

> ⚠️ She uses an unofficial WhatsApp connection, so give her a spare number, not your own. There's also a [pretend WhatsApp](docs/decisions/0012-stickers-images-and-the-mock-testing-environment.md) for testing without a phone.

## 🗂 Project layout

| Path | What's inside |
|---|---|
| [`src/transport`](src/transport) | WhatsApp, real and pretend |
| [`src/identity`](src/identity) | Clubs, roles and who may do what |
| [`src/agent`](src/agent) | When she speaks, and each conversation |
| [`src/tools`](src/tools) | Apps, memory, roles and automations |
| [`viewer`](viewer) | A read-only page to see what she sees (runs on your machine only) |
| [`docs/decisions`](docs/decisions) | Every big choice, and what was turned down |

## 🤗 Contributing

1. Fork the repository.
2. Create a new branch: `git checkout -b feature-name`.
3. Make your changes, and run `pnpm typecheck` and `pnpm test`.
4. Push your branch: `git push origin feature-name`.
5. Create a pull request.

## 🧾 License

[MIT](LICENSE), except [`vendor/rocky-proxy`](vendor/rocky-proxy), which is [Apache-2.0](vendor/rocky-proxy/LICENSE.md).

A fan-made personality inspired by *SPY×FAMILY*. Not affiliated with its creators, WhatsApp or Google.

<p align="center">Made with ❤️ by <a href="https://thatsmeadarsh.com">Adarsh Gupta</a></p>
