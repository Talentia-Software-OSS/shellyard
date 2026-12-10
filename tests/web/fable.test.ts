import { describe, expect, it } from 'vitest';
import type { UsageLine, UsagePeriod } from '../../src/shared/types.js';
import { fableShare, isFable, shareLabel } from '../../src/web/fable.js';

const line = (key: string, costUsd: number, tokensIn = 0, tokensOut = 0, label = key): UsageLine => ({ key, label, costUsd, tokensIn, tokensOut });
const period = (byModel: UsageLine[]): UsagePeriod => ({ costUsd: byModel.reduce((s, l) => s + (l.costUsd ?? 0), 0), tokensIn: 0, tokensOut: 0, byModel, byStory: [] });

describe('isFable', () => {
  it('knows Fable models by id or by name', () => {
    expect(isFable(line('claude-fable-5-2', 0))).toBe(true);
    expect(isFable(line('claude-fable-5', 0))).toBe(true);
    expect(isFable(line('x', 0, 0, 0, 'Fable 5.2'))).toBe(true);
  });
  it('leaves the other models and look-alike names out', () => {
    expect(isFable(line('claude-opus-5-5', 0, 0, 0, 'Opus 5.5'))).toBe(false);
    expect(isFable(line('unknown', 0, 0, 0, 'Unknown model'))).toBe(false);
    expect(isFable(line('claude-fabled-1', 0, 0, 0, 'Fabled 1'))).toBe(false);
  });
});

describe('fableShare', () => {
  it('adds up every Fable model and compares it with the whole period', () => {
    const s = fableShare(period([line('claude-opus-5-5', 30, 800, 100), line('claude-fable-5-2', 6, 80, 20), line('claude-fable-5', 4, 0, 0)]))!;
    expect(s.costUsd).toBeCloseTo(10);
    expect(s.tokensIn).toBe(80);
    expect(s.tokensOut).toBe(20);
    expect(s.costShare).toBeCloseTo(0.25);
    expect(s.tokenShare).toBeCloseTo(0.1);
    expect(s.models.map((m) => m.key)).toEqual(['claude-fable-5-2', 'claude-fable-5']);
  });
  it('is null when no Fable model was used', () => {
    expect(fableShare(period([line('claude-opus-5-5', 3)]))).toBeNull();
    expect(fableShare(period([]))).toBeNull();
  });
  it('gives a zero share, not a division by zero, when nothing was spent', () => {
    const s = fableShare(period([line('claude-fable-5-2', 0)]))!;
    expect(s.costShare).toBe(0);
    expect(s.tokenShare).toBe(0);
  });
});

describe('shareLabel', () => {
  it('rounds to whole percents and never shows a little use as none', () => {
    expect(shareLabel(0)).toBe('0%');
    expect(shareLabel(0.004)).toBe('<1%');
    expect(shareLabel(0.254)).toBe('25%');
    expect(shareLabel(1)).toBe('100%');
    expect(shareLabel(Number.NaN)).toBe('0%');
  });
});
