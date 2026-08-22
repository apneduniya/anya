/**
 * Shared contract for the `WhatsAppTransport` port. Every adapter — the `fake`
 * (run in the default `pnpm test`) and, manually, `zaileys` (`pnpm test:live`)
 * — must pass this exact suite unmodified. This is what makes "swappable
 * adapter" a fact rather than a hope (agents/conventions/vendor-adapters.md
 * rule 5; agents/workflows/testing.md).
 *
 * Deliberately a plain `.ts` file, not `*.test.ts` — vitest's default include
 * glob must not pick this up and run it with no adapter injected. Callers:
 * `fake/fake.test.ts` and `zaileys/zaileys.contract.live.test.ts`.
 *
 * Scope note: the "malformed vendor payload never crashes normalisation"
 * behaviour is deliberately NOT asserted here. It doesn't generalise across
 * adapters — the fake has no vendor-payload parsing layer to violate at all,
 * so an assertion here would either be vacuous for the fake or force an
 * artificial "malformed" concept onto it for no test value. That behaviour is
 * covered where it actually applies: `zaileys/normalise.test.ts` and
 * `zaileys/errors.test.ts`. Per this repo's own DRY guidance
 * (agents/conventions/typescript.md) — duplication is cheaper than the wrong
 * abstraction, and forcing a shared shape here would be the wrong abstraction.
 */
import { describe, expect, it } from "vitest";
import { toJid } from "./jid.js";
import type { QuoteTarget } from "./quote-target.js";
import type { Jid, WhatsAppTransport } from "./types.js";

const DEFAULT_TEST_CHAT_JID = toJid("919999999999@s.whatsapp.net");

/**
 * `targetChatJid` defaults to a fixture JID that only the fake adapter treats
 * as a real conversation. A live run against zaileys must override it with a
 * chat the paired account is actually in — see
 * `zaileys/zaileys.contract.live.test.ts` — otherwise the send() assertions
 * would fail against a nonexistent number for reasons unrelated to the
 * contract itself.
 */

export function runWhatsAppTransportContract(
  adapterName: string,
  makeAdapter: () => WhatsAppTransport,
  /**
   * `quoteTarget`, if supplied, lets an adapter that reports `replyQuotes: true`
   * be exercised with a real `send(chat, text, { replyTo })` call — see the
   * "send() with replyTo" test below. Not required: an adapter with no
   * meaningful target to quote (or that reports the capability `false`) just
   * skips that one assertion, same as any other capability-gated test in this
   * file already does. Deliberately NOT synthesised with a fabricated id by
   * default — a fabricated id is exactly right for `mock` (nothing checks it
   * against a real message) but wrong for a *live* adapter, where it would
   * silently prove nothing about whether a genuine quote round-trips.
   */
  options: { targetChatJid?: Jid; quoteTarget?: QuoteTarget } = {},
): void {
  const targetChatJid = options.targetChatJid ?? DEFAULT_TEST_CHAT_JID;

  describe(`WhatsAppTransport contract: ${adapterName}`, () => {
    it("starts and transitions to connected", async () => {
      const transport = makeAdapter();
      const statuses: string[] = [];
      transport.onStateChange((s) => statuses.push(s.status));
      await transport.start();
      expect(statuses).toContain("connected");
      await transport.stop();
    });

    it("declares every capability as an explicit boolean, never undefined", () => {
      const transport = makeAdapter();
      const values = Object.values(transport.capabilities);
      expect(values.length).toBeGreaterThan(0);
      for (const value of values) {
        expect(typeof value).toBe("boolean");
      }
    });

    it("send() resolves with a providerMessageId once connected", async () => {
      const transport = makeAdapter();
      await transport.start();
      const result = await transport.send(targetChatJid, "contract test message");
      expect(result).toHaveProperty("providerMessageId");
      expect(
        result.providerMessageId === null || typeof result.providerMessageId === "string",
      ).toBe(true);
      await transport.stop();
    });

    it("send() rejects rather than hanging when the transport is not connected", async () => {
      const transport = makeAdapter();
      await expect(transport.send(targetChatJid, "should fail")).rejects.toBeInstanceOf(Error);
    });

    /**
     * This is the assertion the review found missing after two independent
     * fatal bugs shipped past a green suite: nothing anywhere ever called
     * `send()` with `SendOptions.replyTo` populated. A capability flag that
     * says "true" and a per-adapter unit test on the *decision* to quote are
     * both worthless if nothing exercises the actual send with the actual
     * option — that is precisely the gap that let a client-side crash reach
     * production.
     *
     * Runs only when the adapter both reports `replyQuotes: true` AND a
     * `quoteTarget` was supplied — an adapter without one is not silently
     * exempted from having quotes tested, it is explicitly opted out by
     * whoever wires it into this suite, which is a decision that has to be
     * visible in that adapter's own test file, not defaulted away here.
     *
     * Scope, stated plainly rather than implied by the name (found worth
     * saying explicitly in review): this proves the send does not CRASH. It
     * does not and cannot prove the quote is semantically correct — a
     * `QuoteTarget` with a wrong `participant` or a stale `fromMe` still
     * produces a well-formed object that `send()` accepts without complaint.
     * Content correctness is `resolveQuoteTarget`'s job and is asserted in
     * `quote-target.test.ts`; this assertion's job is narrower and exists
     * only to catch a repeat of the specific class of bug that shipped past
     * every other test in this codebase — a send that throws.
     */
    it("send() with a replyTo does not throw and returns a normal SendResult", async () => {
      const transport = makeAdapter();
      if (!transport.capabilities.replyQuotes || options.quoteTarget === undefined) {
        return;
      }
      await transport.start();
      const result = await transport.send(targetChatJid, "quoted contract test message", {
        replyTo: options.quoteTarget,
      });
      expect(result).toHaveProperty("providerMessageId");
      await transport.stop();
    });

    it("sendSticker() resolves with a providerMessageId once connected", async () => {
      const transport = makeAdapter();
      await transport.start();
      const result = await transport.sendSticker(
        targetChatJid,
        Buffer.from("contract test sticker bytes"),
      );
      expect(result).toHaveProperty("providerMessageId");
      expect(
        result.providerMessageId === null || typeof result.providerMessageId === "string",
      ).toBe(true);
      await transport.stop();
    });

    it("sendSticker() rejects rather than hanging when the transport is not connected", async () => {
      const transport = makeAdapter();
      await expect(transport.sendSticker(targetChatJid, Buffer.from("x"))).rejects.toBeInstanceOf(
        Error,
      );
    });

    it("sendAttachment() resolves with a providerMessageId once connected", async () => {
      const transport = makeAdapter();
      await transport.start();
      const result = await transport.sendAttachment(
        targetChatJid,
        "document",
        Buffer.from("contract test document bytes"),
        "application/pdf",
        { fileName: "contract-test.pdf" },
      );
      expect(result).toHaveProperty("providerMessageId");
      expect(
        result.providerMessageId === null || typeof result.providerMessageId === "string",
      ).toBe(true);
      await transport.stop();
    });

    it("sendAttachment() rejects rather than hanging when the transport is not connected", async () => {
      const transport = makeAdapter();
      await expect(
        transport.sendAttachment(targetChatJid, "document", Buffer.from("x"), "application/pdf"),
      ).rejects.toBeInstanceOf(Error);
    });

    it("stop() is idempotent — calling it twice never throws", async () => {
      const transport = makeAdapter();
      await transport.start();
      await transport.stop();
      await expect(transport.stop()).resolves.not.toThrow();
    });

    it("stop() before start() never throws", async () => {
      const transport = makeAdapter();
      await expect(transport.stop()).resolves.not.toThrow();
    });

    it("an unsubscribed onStateChange handler receives nothing further", async () => {
      const transport = makeAdapter();
      let calls = 0;
      const unsubscribe = transport.onStateChange(() => {
        calls++;
      });
      unsubscribe();
      await transport.start();
      expect(calls).toBe(0);
      await transport.stop();
    });

    // The one genuinely adapter-agnostic thing to assert about `onDelete`
    // (plan 0006 D8): there is no shared way to *fire* a delete event across
    // adapters — `fake` has `emitDelete`, `zaileys` needs a real deletion —
    // so the actual "event round-trips with correct data" behaviour is
    // asserted per-adapter (`fake/fake.test.ts`, a live zaileys test), never
    // here. This just confirms the port shape itself.
    it("onDelete returns a callable unsubscribe function", () => {
      const transport = makeAdapter();
      const unsubscribe = transport.onDelete(() => {});
      expect(typeof unsubscribe).toBe("function");
      expect(() => unsubscribe()).not.toThrow();
    });
  });
}
