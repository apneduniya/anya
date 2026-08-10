/**
 * Constructs zaileys' `Client`. The only file in this adapter that touches
 * `ClientOptions` directly, so every "what did we actually configure and why"
 * question has one place to answer it.
 */
import {
  Client,
  FileAuthStore,
  type AuthStoreBundle,
  type ClientOptions,
} from "zaileys";
import type { AuthStoreConfig } from "../types.js";

/**
 * Maps our domain-shaped `AuthStoreConfig` onto zaileys' `AuthStoreBundle`.
 * This is the ONLY function that needs to change if ADR 0007's revisit trigger
 * fires and session storage moves to the Postgres-backed adapter — the port,
 * every caller, and every other file in this module stay untouched.
 */
export function toAuthStoreBundle(config: AuthStoreConfig): AuthStoreBundle {
  switch (config.kind) {
    case "file":
      return new FileAuthStore({ basePath: config.dir });
  }
}

export interface ZaileysClientConfig {
  readonly authMethod: "pairing" | "qr";
  readonly phoneNumber?: string;
  readonly authStore: AuthStoreConfig;
  /** e.g. "/" — zaileys computes `MessageContext.isPrefix` from this itself. */
  readonly commandPrefix: string;
}

export function createClient(config: ZaileysClientConfig): Client {
  const options: ClientOptions = {
    authType: config.authMethod,
    // Spread conditionally rather than assign `undefined` directly —
    // `exactOptionalPropertyTypes` distinguishes "key absent" from "key present
    // with value undefined", and ClientOptions.phoneNumber wants the former.
    ...(config.phoneNumber !== undefined
      ? { phoneNumber: config.phoneNumber }
      : {}),
    auth: toAuthStoreBundle(config.authStore),
    commandPrefix: config.commandPrefix,
    // We drive `connect()` explicitly (see zaileys/index.ts) rather than trust
    // the constructor's implicit auto-connect, so no event listener can race
    // construction — the same reasoning docs/architecture.md §9 step 4 states.
    autoConnect: false,
    // zaileys' own default (true) already drops events for our own messages at
    // the inbound-pipeline level; we additionally check `isFromMe` ourselves in
    // zaileys/index.ts as defense-in-depth, so this is left at its default
    // rather than disabled — both layers should agree, not fight each other.
    // ignoreMe: true (default, not overridden)
    //
    // Deliberately disabled: both print connection lifecycle info straight to
    // stdout, bypassing our pino logger and its redaction paths entirely. Our
    // own event listeners (connect/disconnect/qr/pairing-code/reconnecting)
    // already give full operator visibility through logging we control — see
    // zaileys/index.ts.
    qrTerminal: false,
    statusLog: false,
    // authGuard and operationGuard are left at their defaults (both enabled) —
    // they are zaileys' own ban-avoidance throttling and this adapter has no
    // reason to weaken them.
  };
  return new Client(options);
}
