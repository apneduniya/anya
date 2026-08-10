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
  "config.notion.token",
  "config.publish",
  "config.listen",
  "config.model.anthropicApiKey",
  "headers.authorization",
];

export function createLogger(opts: { level: string; pretty: boolean }): Logger {
  return pino({
    level: opts.level,
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    ...(opts.pretty
      ? { transport: { target: "pino/file", options: { destination: 1 } } }
      : {}),
  });
}

export type { Logger };
