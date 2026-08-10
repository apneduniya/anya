/**
 * Runs the shared WhatsAppTransport contract against a real, already-paired
 * zaileys session. Needs a valid session already present at
 * `WHATSAPP_SESSION_DIR`, plus `WHATSAPP_GROUP_JID` set to a group the account
 * is actually in — the contract suite's send() test posts one message there.
 * Never runs in the default `pnpm test`. See agents/workflows/testing.md and
 * agents/workflows/whatsapp-pairing.md.
 */
import { loadConfig } from "../../config/index.js";
import { createLogger } from "../../lib/logger.js";
import { toJid } from "../jid.js";
import { runWhatsAppTransportContract } from "../transport.contract.js";
import { createZaileysTransport } from "./index.js";

const config = loadConfig();

if (!config.whatsapp.groupJid) {
  throw new Error(
    "WHATSAPP_GROUP_JID must be set to run the live zaileys contract suite — " +
      "see agents/workflows/whatsapp-pairing.md for how to discover it.",
  );
}

runWhatsAppTransportContract(
  "zaileys (live)",
  () =>
    createZaileysTransport(
      {
        authMethod: config.whatsapp.authMethod,
        ...(config.whatsapp.phoneNumber !== undefined
          ? { phoneNumber: config.whatsapp.phoneNumber }
          : {}),
        authStore: { kind: "file", dir: config.whatsapp.sessionDir },
        commandPrefix: config.whatsapp.commandPrefix,
      },
      // "silent" suppresses output for the contract run itself; the transport's
      // own operational logs are not the thing under test here.
      { log: createLogger({ level: "silent", pretty: false }) },
    ),
  { targetChatJid: toJid(config.whatsapp.groupJid) },
);
