# 0003. Host on a Hetzner CX23; Postgres on Neon

- **Status:** superseded by [0004](0004-hosting-on-borrowed-aws.md) — retained as the documented fallback
- **Date:** 2026-08-10

## Context

Anya holds a persistent WhatsApp Web socket, so she needs an always-on process. Nothing in the
system can be serverless — this is the irreducible infrastructure floor (research §26).

Requirements are modest: `zaileys` is a WebSocket client with no browser, so the memory budget is
one Node process plus Claude Agent SDK subprocesses per active session.

Options compared (research §24-26):

| Option | Specs | Price | Region |
|---|---|---|---|
| **Hetzner CX23** | 2 vCPU, **4 GB**, 40 GB NVMe | **€5.49/mo** | EU only (FSN/NBG/HEL) |
| DigitalOcean Basic | 1 vCPU, 2 GB, 50 GB | $12/mo | Bangalore available |
| RackNerd annual KVM | 2 vCPU, 2 GB, 40 GB | ~$17.98/yr | US only |
| Oracle Always Free | 2 ARM cores, 12 GB | $0 | India regions |

The DigitalOcean $200 GitHub Student credit that originally motivated this comparison **no longer
exists** — DigitalOcean left the Student Developer Pack on 2026-08-01, and the expiry was applied
retroactively to credits already granted (research §25).

## Decision

**Hetzner CX23** (2 vCPU, 4 GB, 40 GB), EU region. **Neon** for managed Postgres on its free tier.

## Consequences

**Easier:** 4 GB gives comfortable headroom for concurrent agent sessions. Prices are published
and stable, and Hetzner is a large, boring provider — appropriate for something a chapter depends
on for event reminders. Neon's free tier covers the mention cache with room to spare, and removes
database operations entirely.

**Harder:** no Asia region on Hetzner's cost-optimized plans, so ~150 ms extra latency from
Bengaluru. Irrelevant for a chat bot, but it does mean the data sits in the EU — worth knowing if
anyone asks where chapter data lives.

**Cost:** ~$6.40/mo plus ~€0.50 for IPv4. The VM is under 20% of total spend; model usage
dominates (research §24).

## Alternatives considered

**Oracle Cloud Always Free** (2 ARM cores, 12 GB, free forever, India regions available).
Rejected on governance, not capacity: Oracle **silently halved** the Always Free ARM allowance
from 4 OCPU/24 GB to 2 OCPU/12 GB on 2026-06-15 with no announcement — users discovered it when
instances were shut down — and began terminating over-limit instances from 2026-08-18. ARM quota
in India regions is also frequently exhausted. Unacceptable for production; acceptable for
staging if a free box is wanted later.

**DigitalOcean, Bangalore** ($12/mo, 2 GB). The India region is a genuine advantage for latency
and for optics on an Indian community project. Rejected on value — half the RAM for roughly twice
the price. Revisit if data locality becomes a stated requirement.

**RackNerd annual** (~$1.50/mo equivalent). Cheapest by a wide margin, but the price could not be
verified — `my.racknerd.com` returned HTTP 403 and the figure came from an affiliate comparison
site. Also US-only and a small provider. The ~$5/mo saving is not worth reduced reliability on a
stack whose largest cost is elsewhere.

**Hetzner CAX11 ARM** (€5.99). Rejected: €0.50 *more* than the x86 CX23 while adding ARM
native-module risk for no benefit.
