/**
 * The shared "given an inbound message, decide whether Anya responds and do
 * so" sequencing — extracted out of `src/index.ts`'s `onMessage` closure so
 * `scripts/mock-whatsapp.ts` exercises the exact same pipeline as production,
 * not a hand-copied twin that could quietly drift from it.
 *
 * Deliberately thin: every actual rule lives elsewhere (`identity/trigger.ts`'s
 * `isTriggered`, `identity/access.ts`'s `resolveAccess`, `turn.ts`'s `runTurn`)
 * — this file only sequences calls to them and dispatches the reply, matching
 * `agent/`'s "must not contain business rules" charter
 * (docs/architecture.md §3): the rules stay owned by the modules that already
 * owned them, this is not a second copy of any of them.
 */
import { readFile } from "node:fs/promises";
import type { Organization } from "../identity/organization.js";
import { isTriggered, resolveAccess } from "../identity/index.js";
import type { Db } from "../db/index.js";
import type { Clock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";
import {
  recordInboundMessage,
  type InboundMessage,
  type Jid,
  type WhatsAppTransport,
} from "../transport/index.js";
import { STICKER_MANIFEST } from "./persona/stickers/manifest.js";
import { runTurn, type RunTurnDeps } from "./turn.js";
import type { NotionMcpConfig } from "../tools/notion/index.js";

export interface MessageHandlerDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
  readonly sessionFactory: RunTurnDeps["sessionFactory"];
  /** Narrower than the full `WhatsAppTransport` port — this function's
   * dependency surface stays exactly what it uses. `capabilities` is
   * needed to check `stickers` before ever attempting `sendSticker`. */
  readonly transport: Pick<
    WhatsAppTransport,
    "send" | "sendSticker" | "capabilities"
  >;
  /** `messages.sourceVendor` — "zaileys" in production, "mock" for the local
   * testing environment (`scripts/mock-whatsapp.ts`). */
  readonly sourceVendor: string;
  readonly organization: Organization | null;
  readonly configuredGroupJid: Jid | null;
  readonly configuredOrganiserDmJid: Jid | null;
  readonly notion: NotionMcpConfig;
  readonly mainModel: string;
  readonly confirmationClassifier: RunTurnDeps["confirmationClassifier"];
  readonly dryRun: boolean;
}

/**
 * Fire-and-forget by design, matching how `transport.onMessage`'s handler is
 * called today — errors are logged, never thrown back at the transport's
 * event emitter.
 */
export function handleIncomingMessage(
  deps: MessageHandlerDeps,
  message: InboundMessage,
): void {
  void recordInboundMessage(
    deps.db,
    deps.clock,
    message,
    deps.sourceVendor,
  ).catch((err: unknown) => {
    deps.log.error(
      { err, chatId: message.chatId },
      "failed to record inbound message",
    );
  });

  if (deps.configuredGroupJid === null) {
    deps.log.warn(
      { chatId: message.chatId, isGroup: message.isGroup },
      "discovery mode: no WHATSAPP_GROUP_JID set — set this env var to the chatId above, then restart",
    );
    return;
  }

  // docs/architecture.md §5 steps 2-3: the trigger gate, then access
  // resolution. Anya only ever reacts within the configured group or the
  // pre-configured organiser DM — anything else gets silence, matching an
  // unrecognised sender's empty capability set (identity/access.ts),
  // enforced formally by agent/'s capability→tool mapping (ADR 0011 §3).
  const isFromConfiguredGroup =
    message.isGroup && message.chatId === deps.configuredGroupJid;
  const isFromOrganiserDm =
    !message.isGroup &&
    deps.configuredOrganiserDmJid !== null &&
    message.chatId === deps.configuredOrganiserDmJid;

  if (!isFromConfiguredGroup && !isFromOrganiserDm) return;
  if (!isTriggered(message)) return;

  void (async () => {
    // No domainId here: nothing yet tags a message to a domain, so only
    // org-wide grants (and the organiser-DM bypass) can ever apply at this
    // phase — see identity/capabilities.ts's doc comment on domain scoping.
    const capabilities = await resolveAccess(deps.db, {
      isFromOrganiserDm,
      organization: deps.organization,
      contactJid: message.senderJid,
    });

    // Nothing for the model to respond to — checking text alone here would
    // silently drop every uncaptioned image (a real bug this project caught
    // before it shipped, not a hypothetical one).
    if (message.text === null && message.image === null) return;

    const result = await runTurn(
      {
        db: deps.db,
        clock: deps.clock,
        log: deps.log,
        sessionFactory: deps.sessionFactory,
        organizationId: deps.organization?.id ?? null,
        notion: deps.notion,
        mainModel: deps.mainModel,
        confirmationClassifier: deps.confirmationClassifier,
        dryRun: deps.dryRun,
      },
      {
        senderJid: message.senderJid,
        chatId: message.chatId,
        text: message.text,
        image: message.image,
        capabilities,
      },
    );

    if (result.isError) {
      deps.log.error({ chatId: message.chatId }, "agent: turn ended in error");
    }

    if (deps.dryRun) {
      if (result.replyText !== null || result.sticker !== null) {
        deps.log.info(
          {
            chatId: message.chatId,
            replyText: result.replyText,
            sticker: result.sticker,
          },
          "dryRun: would reply",
        );
      }
      return;
    }

    if (result.replyText !== null) {
      await deps.transport.send(message.chatId, result.replyText);
    }

    if (result.sticker !== null) {
      if (!deps.transport.capabilities.stickers) {
        deps.log.warn(
          { chatId: message.chatId, sticker: result.sticker },
          "agent: model chose a sticker but this transport doesn't support sending one",
        );
      } else {
        const entry = STICKER_MANIFEST[result.sticker];
        if (!entry) {
          // Unreachable given result.sticker is only ever set by
          // isStickerMood-validated data (sticker-marker.ts) — guarded
          // anyway rather than asserted, since STICKER_MANIFEST's index
          // signature can't prove it to the type checker.
          deps.log.error(
            { chatId: message.chatId, sticker: result.sticker },
            "agent: chosen sticker mood has no manifest entry — this should be unreachable",
          );
        } else {
          try {
            const bytes = await readFile(entry.path);
            await deps.transport.sendSticker(message.chatId, bytes);
          } catch (err: unknown) {
            deps.log.error(
              { err, chatId: message.chatId, sticker: result.sticker },
              "agent: failed to send the chosen sticker",
            );
          }
        }
      }
    }
  })().catch((err: unknown) => {
    deps.log.error({ err, chatId: message.chatId }, "agent turn failed");
  });
}
