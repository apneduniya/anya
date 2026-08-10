import { describe, expect, it } from 'vitest';
import { mapRateLimits, windowLabel } from './auth.js';
import type { RateLimitSnapshot } from './protocol.js';

describe('windowLabel', () => {
  it('formats common rolling windows', () => {
    expect(windowLabel(300, 'x')).toBe('5h');
    expect(windowLabel(60, 'x')).toBe('1h');
    expect(windowLabel(10080, 'x')).toBe('weekly');
    expect(windowLabel(1440, 'x')).toBe('1d');
    expect(windowLabel(45, 'x')).toBe('45m');
  });

  it('falls back when the duration is unknown', () => {
    expect(windowLabel(null, 'primary')).toBe('primary');
  });
});

describe('mapRateLimits', () => {
  it('maps the codex snapshot into the unified shape', () => {
    const snap: RateLimitSnapshot = {
      limitId: 'codex',
      limitName: 'Codex',
      primary: { usedPercent: 12.5, windowDurationMins: 300, resetsAt: 1_700_000_000 },
      secondary: { usedPercent: 80, windowDurationMins: 10080, resetsAt: null },
      credits: { hasCredits: true, unlimited: false, balance: '4.20' },
      planType: 'plus',
    };

    expect(mapRateLimits(snap)).toEqual({
      primary: { usedPercent: 12.5, windowMinutes: 300, resetsAt: 1_700_000_000, label: '5h' },
      secondary: { usedPercent: 80, windowMinutes: 10080, resetsAt: undefined, label: 'weekly' },
      credits: { hasCredits: true, unlimited: false, balance: '4.20' },
      planType: 'plus',
    });
  });

  it('tolerates a sparse snapshot', () => {
    const snap: RateLimitSnapshot = {
      limitId: null,
      limitName: null,
      primary: null,
      secondary: null,
      credits: null,
      planType: null,
    };
    expect(mapRateLimits(snap)).toEqual({
      primary: undefined,
      secondary: undefined,
      credits: undefined,
      planType: undefined,
    });
  });
});
