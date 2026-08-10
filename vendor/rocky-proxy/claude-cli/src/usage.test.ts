import { describe, expect, it } from 'vitest';
import { mapClaudeUsage } from './usage.js';

describe('mapClaudeUsage', () => {
  it('maps five_hour → primary and seven_day → secondary', () => {
    const limits = mapClaudeUsage({
      subscription_type: 'team',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 95, resets_at: '2026-06-14T18:49:59.000+00:00' },
        seven_day: { utilization: 49, resets_at: '2026-06-14T21:59:59.000+00:00' },
        seven_day_sonnet: { utilization: 14, resets_at: '2026-06-29T09:30:00.000+00:00' },
      },
    });
    expect(limits).toEqual({
      primary: {
        usedPercent: 95,
        windowMinutes: 300,
        resetsAt: Math.floor(Date.parse('2026-06-14T18:49:59.000+00:00') / 1000),
        label: '5h',
      },
      secondary: {
        usedPercent: 49,
        windowMinutes: 10080,
        resetsAt: Math.floor(Date.parse('2026-06-14T21:59:59.000+00:00') / 1000),
        label: 'weekly',
      },
      weeklySonnet: {
        usedPercent: 14,
        windowMinutes: 10080,
        resetsAt: Math.floor(Date.parse('2026-06-29T09:30:00.000+00:00') / 1000),
        label: 'weekly-sonnet',
      },
      planType: 'team',
    });
  });

  it('tolerates null windows and a missing reset time', () => {
    const limits = mapClaudeUsage({
      subscription_type: 'pro',
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 0, resets_at: null }, seven_day: null },
    });
    expect(limits).toEqual({
      primary: { usedPercent: 0, windowMinutes: 300, resetsAt: undefined, label: '5h' },
      secondary: undefined,
      weeklySonnet: undefined,
      planType: 'pro',
    });
  });

  it('returns undefined when limits are unavailable (API-key billing)', () => {
    expect(mapClaudeUsage({ rate_limits_available: false })).toBeUndefined();
    expect(mapClaudeUsage({ rate_limits_available: true })).toBeUndefined();
    expect(mapClaudeUsage(undefined)).toBeUndefined();
  });
});
