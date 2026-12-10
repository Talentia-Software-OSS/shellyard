import { describe, expect, it } from 'vitest';
import type { UsageLine, UsagePeriod } from '../../src/shared/types.js';
import { breakdownFor, hasBothPlaces } from '../../src/web/usage-where.js';

const line = (key: string, costUsd: number, tokensIn = 0, tokensOut = 0): UsageLine => ({ key, label: key.toUpperCase(), tokensIn, tokensOut, costUsd });
const both: UsagePeriod = {
  costUsd: 10,
  byModel: [line('opus', 7, 700, 70), line('haiku', 3, 300, 30)],
  byStory: [line('a', 6), line('', 4)],
  wsl: { costUsd: 4, byModel: [line('haiku', 3, 300, 30), line('opus', 1, 100, 10)], byStory: [line('', 4)] },
};

describe('breakdownFor', () => {
  it('shows everything, the part of WSL, or what is left for the machine itself', () => {
    expect(breakdownFor(both, 'all')).toBe(both);
    expect(breakdownFor(both, 'wsl')).toBe(both.wsl);
    const host = breakdownFor(both, 'host');
    expect(host.costUsd).toBeCloseTo(6);
    // A model used only in WSL, and an area worked on only there, leave no empty line behind.
    expect(host.byModel).toEqual([line('opus', 6, 600, 60)]);
    expect(host.byStory).toEqual([line('a', 6)]);
  });

  it('takes a period without WSL as the machine itself, and its WSL part as empty', () => {
    const plain: UsagePeriod = { costUsd: 2, byModel: [line('opus', 2)], byStory: [line('', 2)] };
    expect(breakdownFor(plain, 'host')).toBe(plain);
    expect(breakdownFor(plain, 'wsl')).toEqual({ costUsd: 0, byModel: [], byStory: [] });
  });

  it('drops what a subtraction of sums leaves behind', () => {
    const p: UsagePeriod = { costUsd: 0.3, byModel: [line('opus', 0.1 + 0.2)], byStory: [], wsl: { costUsd: 0.3, byModel: [line('opus', 0.3)], byStory: [] } };
    expect(breakdownFor(p, 'host').byModel).toEqual([]);
  });
});

describe('hasBothPlaces', () => {
  it('offers the choice only when the machine itself and WSL both have amounts', () => {
    expect(hasBothPlaces(both)).toBe(true);
    expect(hasBothPlaces({ costUsd: 2, byModel: [line('opus', 2)], byStory: [] })).toBe(false);
    // Everything ran in WSL: one place again.
    expect(hasBothPlaces({ costUsd: 2, byModel: [line('opus', 2)], byStory: [], wsl: { costUsd: 2, byModel: [line('opus', 2)], byStory: [] } })).toBe(false);
    expect(hasBothPlaces({ costUsd: 0, byModel: [], byStory: [] })).toBe(false);
  });
});
