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
  options: { targetChatJid?: Jid } = {},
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
      const result = await transport.send(
        targetChatJid,
        "contract test message",
      );
      expect(result).toHaveProperty("providerMessageId");
      expect(
        result.providerMessageId === null ||
          typeof result.providerMessageId === "string",
      ).toBe(true);
      await transport.stop();
    });

    it("send() rejects rather than hanging when the transport is not connected", async () => {
      const transport = makeAdapter();
      await expect(
        transport.send(targetChatJid, "should fail"),
      ).rejects.toBeInstanceOf(Error);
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
        result.providerMessageId === null ||
          typeof result.providerMessageId === "string",
      ).toBe(true);
      await transport.stop();
    });

    it("sendSticker() rejects rather than hanging when the transport is not connected", async () => {
      const transport = makeAdapter();
      await expect(
        transport.sendSticker(targetChatJid, Buffer.from("x")),
      ).rejects.toBeInstanceOf(Error);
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
        result.providerMessageId === null ||
          typeof result.providerMessageId === "string",
      ).toBe(true);
      await transport.stop();
    });

    it("sendAttachment() rejects rather than hanging when the transport is not connected", async () => {
      const transport = makeAdapter();
      await expect(
        transport.sendAttachment(
          targetChatJid,
          "document",
          Buffer.from("x"),
          "application/pdf",
        ),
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
