import { describe, expect, it } from 'vitest';
import { resolveBarLimits, resolveEffects } from '../../src/web/effects.js';
import { accountFor, clockLabel, durationLabel, formatCost, formatTokens, formatUsd, limitDisplay, limitsProvider, needleAngle, odometerDigits, revLevel, zoneOf } from '../../src/web/gauges.js';
import type { ProviderUsage, UsageSummary } from '../../src/shared/types.js';

describe('needleAngle', () => {
  it('sweeps 240 degrees, from -120 at zero to +120 at full scale', () => {
    expect(needleAngle(0, 100)).toBe(-120);
    expect(needleAngle(50, 100)).toBe(0);
    expect(needleAngle(100, 100)).toBe(120);
    expect(needleAngle(25, 100)).toBe(-60);
  });
  it('stops at the ends of the scale', () => {
    expect(needleAngle(-5, 100)).toBe(-120);
    expect(needleAngle(250, 100)).toBe(120);
  });
  it('rests at zero for values that make no sense', () => {
    expect(needleAngle(Number.NaN, 100)).toBe(-120);
    expect(needleAngle(10, 0)).toBe(-120);
    expect(needleAngle(10, -3)).toBe(-120);
    expect(needleAngle(Number.POSITIVE_INFINITY, 100)).toBe(120);
  });
});

describe('zoneOf', () => {
  it('is ok below 70, a warning from 70, danger from 90', () => {
    expect(zoneOf(0)).toBe('ok');
    expect(zoneOf(69.9)).toBe('ok');
    expect(zoneOf(70)).toBe('warn');
    expect(zoneOf(89.9)).toBe('warn');
    expect(zoneOf(90)).toBe('danger');
    expect(zoneOf(140)).toBe('danger');
  });
});

describe('limitDisplay', () => {
  const now = 1_000_000_000_000;
  const hour = 3_600_000;
  it('says there is no data when there is none', () => {
    expect(limitDisplay(null, null, now)).toEqual({ state: 'no-data', pct: 0, resetsIn: '', resetsAt: '', age: '' });
  });
  it('shows a fresh reading with the time left and its age', () => {
    expect(limitDisplay({ usedPercentage: 58.4, resetsAt: now + hour + 12 * 60_000 }, now - 20_000, now)).toMatchObject({ state: 'ok', pct: 58, resetsIn: '1h 12m', age: '20s ago' });
  });
  it('calls a reading taken this instant "just now"', () => {
    expect(limitDisplay({ usedPercentage: 40, resetsAt: now + hour }, now, now).age).toBe('just now');
  });
  it('tells how old an old reading is', () => {
    expect(limitDisplay({ usedPercentage: 40, resetsAt: now + hour }, now - 3 * hour, now).age).toBe('3h 0m ago');
  });
  it('does not show a reading as current once its limit has reset', () => {
    expect(limitDisplay({ usedPercentage: 97, resetsAt: now - 1000 }, now - 2 * hour, now)).toEqual({ state: 'expired', pct: 0, resetsIn: '', resetsAt: '', age: '2h 0m ago' });
  });
  it('keeps the percentage within the scale', () => {
    expect(limitDisplay({ usedPercentage: 130, resetsAt: now + hour }, now, now).pct).toBe(100);
  });
});

describe('revLevel', () => {
  it('is zero at rest and full at a heavy stream', () => {
    expect(revLevel(0)).toBe(0);
    expect(revLevel(-10)).toBe(0);
    expect(revLevel(20_000)).toBe(1);
    expect(revLevel(5_000_000)).toBe(1);
  });
  it('rises quickly at first, so a trickle is visible', () => {
    expect(revLevel(20)).toBeGreaterThan(0.2);
    expect(revLevel(20)).toBeLessThan(0.4);
    expect(revLevel(600)).toBeGreaterThan(revLevel(20));
    expect(revLevel(6000)).toBeGreaterThan(revLevel(600));
    expect(revLevel(6000)).toBeLessThan(1);
  });
});

describe('formatting', () => {
  it('formats dollars', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.004)).toBe('$0.00');
    expect(formatUsd(14.2)).toBe('$14.20');
    expect(formatUsd(999.994)).toBe('$999.99');
    expect(formatUsd(1204.4)).toBe('$1,204');
  });
  it('formats token counts compactly', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(12_340)).toBe('12.3k');
    expect(formatTokens(1_200_000)).toBe('1.2M');
    expect(formatTokens(999_999)).toBe('1.0M');
  });
  it('formats durations with two units at most', () => {
    expect(durationLabel(0)).toBe('now');
    expect(durationLabel(-50)).toBe('now');
    expect(durationLabel(45_000)).toBe('45s');
    expect(durationLabel(72 * 60_000)).toBe('1h 12m');
    expect(durationLabel(5 * 60_000 + 3000)).toBe('5m');
    expect(durationLabel(76 * 3_600_000)).toBe('3d 4h');
  });
  it('splits a figure into one column per character', () => {
    expect(odometerDigits('$14.20')).toEqual(['$', '1', '4', '.', '2', '0']);
    expect(odometerDigits('')).toEqual([]);
  });
});

describe('effects', () => {
  it('uses the saved level when there is one', () => {
    expect(resolveEffects('off', false)).toBe('off');
    expect(resolveEffects('reduced', false)).toBe('reduced');
    expect(resolveEffects('full', true)).toBe('full');
  });
  it('otherwise follows the system preference for reduced motion', () => {
    expect(resolveEffects(null, false)).toBe('full');
    expect(resolveEffects(null, true)).toBe('reduced');
    expect(resolveEffects('nonsense', true)).toBe('reduced');
  });
});

describe('formatCost', () => {
  it('says when a provider reports no cost, rather than showing zero', () => {
    expect(formatCost(null)).toBe('not reported');
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(3.456)).toBe('$3.46');
  });
});

describe('limitsProvider', () => {
  const period = { costUsd: 0, tokensIn: 0, tokensOut: 0, byModel: [], byStory: [] };
  const provider = (id: string, reading: boolean): ProviderUsage => ({
    id,
    label: id,
    reportsCost: true,
    about: '',
    seen: reading,
    limits: [{ key: 'k', label: 'K', short: 'K', hero: true, reading: reading ? { usedPercentage: 5, resetsAt: 1 } : null }],
    limitsReadAt: reading ? 1 : null,
    accounts: [],
    sessionAccounts: {},
    today: period,
    week: period,
    month: period,
  });
  const summary = (...providers: ProviderUsage[]): UsageSummary => ({
    providers,
    all: { scope: [], costScope: [], today: { tokensIn: 0, tokensOut: 0, costUsd: null, byProvider: [], byStory: [] }, week: { tokensIn: 0, tokensOut: 0, costUsd: null, byProvider: [], byStory: [] }, month: { tokensIn: 0, tokensOut: 0, costUsd: null, byProvider: [], byStory: [] } },
  });

  const open = (id: string, resetsAt: number): ProviderUsage => {
    const p = provider(id, true);
    p.limits[0]!.reading = { usedPercentage: 5, resetsAt };
    return p;
  };

  it('shows the first provider with a reading of an open window, else the main one', () => {
    expect(limitsProvider(summary(provider('a', false), open('b', 200)), 100).id).toBe('b');
    expect(limitsProvider(summary(provider('a', false), provider('b', false)), 100).id).toBe('a');
  });
  it('prefers a window still open to an expired reading of an earlier provider', () => {
    expect(limitsProvider(summary(open('a', 50), open('b', 200)), 100).id).toBe('b');
    expect(limitsProvider(summary(provider('a', false), open('b', 50)), 100).id).toBe('a');
  });
  it("draws the main provider's declared limits with no readings until the first message", () => {
    const p = limitsProvider(null, 100);
    expect(p.limits.map((l) => [l.key, l.reading])).toEqual([['seven_day', null], ['five_hour', null]]);
  });
});

describe('clockLabel', () => {
  it('gives the time of day for today, and the weekday too for another day', () => {
    const now = new Date(2026, 11, 4, 10, 0).getTime();
    expect(clockLabel(new Date(2026, 11, 4, 15, 0).getTime(), now, 'en-GB')).toBe('15:00');
    expect(clockLabel(new Date(2026, 11, 8, 9, 30).getTime(), now, 'en-GB')).toBe('Tue 09:30');
  });
});

describe('accountFor', () => {
  const acc = (key: string, readAt: number) => ({ key, label: key, limits: [], readAt });
  const usage = { accounts: [acc('a:new', 2), acc('a:old', 1)], sessionAccounts: { s1: 'a:old', s2: 'a:gone' } };

  it("shows the account of the session looked at, else the one read last, else none", () => {
    expect(accountFor(usage, 's1')!.key).toBe('a:old');
    // Its own account has no reading yet: nothing, never another account's figures.
    expect(accountFor(usage, 's2')).toBeNull();
    // A session that has said nothing: the account read last.
    expect(accountFor(usage, 's3')!.key).toBe('a:new');
    expect(accountFor(usage, null)!.key).toBe('a:new');
    expect(accountFor({ accounts: [], sessionAccounts: {} }, 's1')).toBeNull();
    expect(accountFor(null)).toBeNull();
  });
});

describe('resolveBarLimits', () => {
  it('shows both limits unless the user chose one', () => {
    expect(resolveBarLimits(null)).toBe('both');
    expect(resolveBarLimits('session')).toBe('session');
    expect(resolveBarLimits('nonsense')).toBe('both');
  });
});
