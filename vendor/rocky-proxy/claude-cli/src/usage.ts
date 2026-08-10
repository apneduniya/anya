import type { RateLimits, RateLimitWindow } from '@rocky-proxy/core';
import { buildClaudeArgs } from './options.js';
import { ClaudeCliTransport } from './transport.js';

/** One window in the CLI's `get_usage` control response. */
interface UsageWindow {
  utilization: number; // already a percentage, 0..100
  resets_at: string | null; // ISO 8601
}

/**
 * Response shape of the `get_usage` control request.
 *
 * This is the same data the interactive `/usage` screen shows — the
 * subscription's rolling windows. The Agent SDK can request it too, but none of
 * the surveyed CLI wrappers surface it. Verified against `claude` 2.1.x.
 */
export interface GetUsageResponse {
  subscription_type?: string;
  rate_limits_available?: boolean;
  rate_limits?: {
    five_hour?: UsageWindow | null;
    seven_day?: UsageWindow | null;
    seven_day_opus?: UsageWindow | null;
    seven_day_sonnet?: UsageWindow | null;
    [key: string]: UsageWindow | null | undefined;
  };
}

function toWindow(
  w: UsageWindow | null | undefined,
  windowMinutes: number,
  label: string
): RateLimitWindow | undefined {
  if (!w || typeof w.utilization !== 'number') return undefined;
  const resetsAt = w.resets_at ? Math.floor(Date.parse(w.resets_at) / 1000) : undefined;
  return {
    usedPercent: w.utilization,
    windowMinutes,
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined,
    label,
  };
}

/**
 * Map the CLI `get_usage` response into the unified {@link RateLimits} shape.
 *
 * `five_hour` → primary, `seven_day` → secondary, matching how Codex's windows
 * are mapped so the same UI meters render for both providers. Returns
 * `undefined` when the account exposes no subscription windows (e.g. API-key
 * billing, where `rate_limits_available` is false).
 */
export function mapClaudeUsage(resp: GetUsageResponse | undefined): RateLimits | undefined {
  if (!resp || resp.rate_limits_available === false) return undefined;
  const limits = resp.rate_limits;
  if (!limits) return undefined;

  const primary = toWindow(limits.five_hour, 300, '5h');
  const secondary = toWindow(limits.seven_day, 10080, 'weekly');
  const weeklySonnet = toWindow(limits.seven_day_sonnet, 10080, 'weekly-sonnet');
  if (!primary && !secondary && !weeklySonnet) return undefined;

  return {
    primary,
    secondary,
    weeklySonnet,
    planType: resp.subscription_type,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('get_usage timed out')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * Read the current subscription rate-limit windows by driving a short-lived
 * `claude` process: spawn → `initialize` → `get_usage` → close. Non-interactive
 * (no turn is sent). Returns `undefined` on any failure or when no windows are
 * exposed, so the UI degrades gracefully.
 */
export async function readRateLimits(env?: NodeJS.ProcessEnv): Promise<RateLimits | undefined> {
  const transport = new ClaudeCliTransport(buildClaudeArgs({}), { env });
  try {
    await withTimeout(transport.control('initialize', { hooks: {} }), 10_000).catch(
      () => undefined
    );
    const resp = await withTimeout(transport.control<GetUsageResponse>('get_usage'), 10_000);
    return mapClaudeUsage(resp);
  } catch {
    return undefined;
  } finally {
    transport.close();
  }
}
