/**
 * Public surface of `transport/`. Nothing outside this module may import
 * `zaileys` directly (AGENTS.md rule 11, enforced by .oxlintrc.json) — everything
 * needed to construct and use a transport is re-exported from here.
 */
export * from "./types.js";
export * from "./jid.js";
export {
  ANYA_CONTACT_JID,
  recordInboundMessage,
  recordOutboundMessage,
  countMessagesSince,
  loadLastOutboundRun,
  markRetracted,
  updateMessageBody,
  findMessageByProviderId,
} from "./repository.js";
export { createZaileysTransport } from "./zaileys/index.js";
