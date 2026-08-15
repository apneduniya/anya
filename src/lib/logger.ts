/**
 * Structured logging. Errors carry context objects, never interpolated strings,
 * so the log stays queryable (agents/conventions/typescript.md).
 *
 * `redact` is not optional politeness: this process holds a WhatsApp session, a
 * Notion token, and the chapter's social OAuth tokens, and on borrowed
 * infrastructure (ADR 0004) the log is one of the easier places to leak them.
 */
import { pino, type Logger } from "pino";

const REDACT_PATHS = [
  "token",
  "apiKey",
  "apiSecret",
  "accessToken",
  "accessTokenSecret",
  "password",
  "authorization",
  "*.token",
  "*.apiKey",
  "*.apiSecret",
  "*.accessToken",
  "*.accessTokenSecret",
  "config.model.anthropicApiKey",
  // Same gap `anthropicApiKey` above was added to close: the field name is
  // `openaiApiKey`, not `apiKey`, so the `*.apiKey` wildcard above does not
  // match it. Pre-existing since `openaiApiKey` was added for embeddings
  // (ADR 0014) — worth closing now that it also powers the cheap classifiers
  // (2026-08-15), which log a real `config` shape in more places.
  "config.model.openaiApiKey",
  "headers.authorization",
  // The dedicated SIM's phone number is longer-lived than the log entries it
  // appears in and is treated as PII, so it's redacted wherever it might be
  // logged as a structured field.
  "config.whatsapp.phoneNumber",
  "phoneNumber",
  "*.phoneNumber",
  // Deliberately NOT redacted: the pairing code (transport/zaileys/index.ts's
  // `pairing-code` handler logs it at `info`, on purpose). On a headless
  // SSH-only box, that log line is the ONLY way an operator retrieves it — see
  // agents/workflows/whatsapp-pairing.md. Unlike the phone number, it is
  // single-use and short-lived under zaileys' own authGuard cooldown, closer
  // to an OTP prompt than a standing credential, so it is not in this list.
];

export function createLogger(opts: { level: string; pretty: boolean }): Logger {
  return pino({
    level: opts.level,
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    // `pino/file` (the previous value here) is NOT a pretty-printer — it's
    // just a different write mechanism (a worker thread writing to an fd)
    // for the exact same raw JSON pino always produces. A real human-facing
    // format needs `pino-pretty` specifically (found in review 2026-08-15,
    // triggered by a real complaint that "pretty" logs looked identical to
    // plain JSON — because they were).
    ...(opts.pretty
      ? {
          transport: {
            target: "pino-pretty",
            options: {
              colorize: true,
              translateTime: "SYS:HH:MM:ss",
              ignore: "pid,hostname",
            },
          },
        }
      : {}),
  });
}

export type { Logger };
