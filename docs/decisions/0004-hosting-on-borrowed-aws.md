# 0004. Host on a third-party AWS account; keep the VM disposable

- **Status:** accepted (supersedes [0003](0003-hosting.md))
- **Date:** 2026-08-10

## Context

[ADR 0003](0003-hosting.md) chose a Hetzner CX23 on the basis that infrastructure cost (~$6.40/mo)
was worth paying for predictability. An AWS instance on **someone else's account** has since become
available at no cost to the chapter, which changes the cost input to zero and adds a Mumbai region
(`ap-south-1`) that Hetzner's cost-optimized plans cannot offer.

It also introduces a class of risk Hetzner did not have: Anya's process holds **live credentials**
— a WhatsApp Web session (equivalent to full account access to the linked number), a Notion
integration token, and OAuth tokens for the chapter's social accounts. On borrowed infrastructure,
whoever administers that account can read all of them.

Sizing note: `zaileys` is a WebSocket client with no browser, so the memory budget is one Node
process plus Claude Agent SDK subprocesses. A `t3.micro` (1 GB) is too tight; **`t3.small` (2 GB)
is the practical floor and `t3.medium` (4 GB) is comfortable.** If the account is older than 12
months there is no AWS free tier, so someone is paying roughly $15-30/mo — worth confirming that
the owner knows.

## Decision

Run on the provided AWS instance, and treat the VM as **disposable and untrusted-adjacent**:

1. **Nothing irreplaceable lives on the instance.** Postgres stays on Neon (external), all
   configuration comes from the environment, and the only local state is the WhatsApp auth
   session — which can be re-paired.
2. **Secrets are scoped so a compromise is survivable and revocable.** One Notion integration
   shared with only the chapter's task database; social tokens issued to Anya specifically; no
   credential reused from any personal account. Every token must be revocable without touching
   anything else.
3. **A written migration path stays current.** Redeploying to a fresh box must be documented in
   `agents/workflows/` and must be a same-day operation.
4. **The account owner is told what runs there.** Anya performs unofficial WhatsApp automation,
   which violates WhatsApp's ToS. That exposure lands on the linked phone number, not on AWS —
   but the owner should know what is running before it runs, not after.

## Consequences

**Easier:** infrastructure cost drops to zero for the chapter. `ap-south-1` puts Anya in Mumbai,
which removes the ~150 ms EU latency and keeps chapter data in India — a real improvement on 0003.

**Harder:**

- **Continuity risk.** A chapter asset on a borrowed personal account ends when the owner changes
  jobs, loses interest, or stops paying. This is the main cost of the decision, and constraint 3
  is the mitigation: because Postgres is external and config is env-driven, the VM is genuinely
  disposable, so migration is a re-deploy rather than a recovery.
- **Confidentiality.** The account administrator can read the instance's memory and disk, and
  therefore every credential Anya holds. Acceptable if that person is trusted; not acceptable
  silently. Constraint 2 limits blast radius to revocable, Anya-specific tokens.
- **No control over the platform.** Instance resizing, region, and lifecycle are someone else's
  decisions.

**Committed to:** if the arrangement ends, fall back to [0003](0003-hosting.md) — Hetzner CX23 at
~$6.40/mo. That ADR stays in the repo as the documented fallback rather than being deleted.

## Alternatives considered

**Hetzner CX23, ~$6.40/mo** (ADR 0003). Still the better answer on control, confidentiality, and
continuity, and it remains the fallback. Rejected for now only because free plus a Mumbai region
is hard to argue against for a community project, given the mitigations above.

**Oracle Cloud Always Free.** Rejected in 0003 on governance — Oracle silently halved the Always
Free ARM allowance on 2026-06-15 and began terminating over-limit instances. That reasoning is
unchanged.

**A chapter-owned AWS account.** The clean long-term answer: same region, same platform, no
borrowed-credential problem. Rejected for now because it needs a billing owner. Revisit if the
chapter ever gets a shared card or sponsor credits — this is the preferred end state.
