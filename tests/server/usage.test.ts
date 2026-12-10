import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ActivityMeter } from '../../src/server/activity.js';
import { CLAUDE_USAGE } from '../../src/server/claude-usage.js';
import { UsageStore, type StatusReport, type UsageProvider } from '../../src/server/usage.js';
import type { LimitReading, UsageSummary } from '../../src/shared/types.js';
import { useTempHome } from '../helpers.js';

const at = (y: number, m: number, d: number, h = 12, min = 0): number => new Date(y, m - 1, d, h, min).getTime();

type Over = Partial<Omit<StatusReport, 'provider' | 'limits'>> & { fiveHour?: LimitReading | null; sevenDay?: LimitReading | null; fable?: LimitReading };

function payload(over: Over = {}): StatusReport {
  const { fiveHour = null, sevenDay = null, fable, ...rest } = over;
  return { provider: 'claude', modelId: 'claude-opus', modelName: 'Opus', costUsd: 0, tokensIn: 0, tokensOut: 0, ...rest, limits: { five_hour: fiveHour, seven_day: sevenDay, ...(fable && { fable }) } };
}
/** The accounts of the Claude Code provider, in the shape main's tests expect: one reading per limit. */
function accountsOf(u: UsageSummary): Array<{ key: string; label: string; fiveHour: LimitReading | null; sevenDay: LimitReading | null; fable?: LimitReading; readAt: number | null }> {
  return u.providers[0]!.accounts.map((a) => {
    const r = (key: string): LimitReading | null => a.limits.find((l) => l.key === key)?.reading ?? null;
    const fable = r('fable');
    return { key: a.key, label: a.label, fiveHour: r('five_hour'), sevenDay: r('seven_day'), ...(fable && { fable }), readAt: a.readAt };
  });
}

// Reports name the account of their session, as the status line makes them do.
const noStory = { storyId: null, storyName: null, account: { key: 'a:1111111111111111', label: 'Me' } };
const anonymous = { storyId: null, storyName: null };

describe('UsageStore', () => {
  const home = useTempHome();
  let now = 0;
  let file = '';
  let store: UsageStore;
  const make = (): UsageStore => new UsageStore({ now: () => now, file });

  beforeEach(() => {
    now = at(2026, 11, 17);
    file = join(home.dir(), 'usage.json');
    store = make();
  });

  it('starts with nothing: no limits, zero cost, empty tables', () => {
    const empty = { costUsd: 0, tokensIn: 0, tokensOut: 0, byModel: [], byStory: [] };
    const s = store.summary();
    expect(s.providers.map((p) => [p.id, p.seen])).toEqual([['claude', false], ['codex', false]]);
    expect(s.providers[0]).toMatchObject({ limitsReadAt: null, accounts: [], sessionAccounts: {}, today: empty, week: empty, month: empty });
    expect(s.providers[0]!.limits.map((l) => l.reading)).toEqual([null, null]);
    expect(s.all).toMatchObject({ scope: [], costScope: [], today: { tokensIn: 0, tokensOut: 0, costUsd: null, byProvider: [], byStory: [] } });
  });

  it('keeps apart what Claude Code inside WSL spent, as a part of the whole, across a restart', () => {
    store.record('win', payload({ costUsd: 2, tokensIn: 200, tokensOut: 20 }), noStory);
    store.record('lin', payload({ costUsd: 0.5, tokensIn: 50, tokensOut: 5 }), { storyId: 'st', storyName: 'Payroll', wsl: true });
    store.record('lin', payload({ costUsd: 0.75, tokensIn: 80, tokensOut: 8, modelId: 'claude-haiku', modelName: 'Haiku' }), { storyId: 'st', storyName: 'Payroll', wsl: true });
    const check = (u: ReturnType<UsageStore['summary']>): void => {
      expect(u.providers[0]!.today.costUsd).toBeCloseTo(2.75);
      expect(u.providers[0]!.today.wsl!.costUsd).toBeCloseTo(0.75);
      expect(u.providers[0]!.today.wsl!.byModel).toEqual([
        { key: 'claude-opus', label: 'Opus', tokensIn: 50, tokensOut: 5, costUsd: 0.5 },
        { key: 'claude-haiku', label: 'Haiku', tokensIn: 30, tokensOut: 3, costUsd: 0.25 },
      ]);
      expect(u.providers[0]!.today.wsl!.byStory).toEqual([{ key: 'st', label: 'Payroll', tokensIn: 80, tokensOut: 8, costUsd: 0.75 }]);
    };
    check(store.summary());
    store.flush();
    check(make().summary());
  });

  it('says nothing of WSL when nothing ran there', () => {
    store.record('win', payload({ costUsd: 2 }), noStory);
    expect(store.summary().providers[0]!.today).not.toHaveProperty('wsl');
  });

  it('turns a session’s running totals into amounts, counting each increase once', () => {
    store.record('s1', payload({ costUsd: 1, tokensIn: 100, tokensOut: 10 }), noStory);
    store.record('s1', payload({ costUsd: 1, tokensIn: 100, tokensOut: 10 }), noStory);
    store.record('s1', payload({ costUsd: 1.5, tokensIn: 180, tokensOut: 25 }), noStory);
    const { today } = store.summary().providers[0]!;
    expect(today.costUsd).toBeCloseTo(1.5);
    expect(today.byModel).toEqual([{ key: 'claude-opus', label: 'Opus', tokensIn: 180, tokensOut: 25, costUsd: 1.5 }]);
  });

  it('adds sessions together and keeps models apart, most expensive first', () => {
    store.record('s1', payload({ costUsd: 1 }), noStory);
    store.record('s2', payload({ costUsd: 3, modelId: 'claude-haiku', modelName: 'Haiku' }), noStory);
    store.record('s3', payload({ costUsd: 0.5 }), noStory);
    const { today } = store.summary().providers[0]!;
    expect(today.costUsd).toBeCloseTo(4.5);
    expect(today.byModel.map((l) => [l.label, l.costUsd])).toEqual([['Haiku', 3], ['Opus', 1.5]]);
  });

  it('attributes what comes after a model switch to the new model', () => {
    store.record('s1', payload({ costUsd: 1 }), noStory);
    store.record('s1', payload({ costUsd: 4, modelId: 'claude-haiku', modelName: 'Haiku' }), noStory);
    expect(store.summary().providers[0]!.today.byModel.map((l) => [l.label, l.costUsd])).toEqual([['Haiku', 3], ['Opus', 1]]);
  });

  it('groups by story, with sessions outside any story under "No story"', () => {
    store.record('s1', payload({ costUsd: 2 }), { storyId: 'a', storyName: 'Payroll' });
    store.record('s2', payload({ costUsd: 1 }), noStory);
    expect(store.summary().providers[0]!.today.byStory).toEqual([
      { key: 'a', label: 'Payroll', tokensIn: 0, tokensOut: 0, costUsd: 2 },
      { key: '', label: 'No area', tokensIn: 0, tokensOut: 0, costUsd: 1 },
    ]);
  });

  it('follows a session moved to another story, and a story that was renamed', () => {
    store.record('s1', payload({ costUsd: 2 }), { storyId: 'a', storyName: 'Payroll' });
    store.record('s1', payload({ costUsd: 5 }), { storyId: 'b', storyName: 'Absence' });
    store.record('s2', payload({ costUsd: 1 }), { storyId: 'a', storyName: 'Payroll export' });
    expect(store.summary().providers[0]!.today.byStory.map((l) => [l.label, l.costUsd])).toEqual([['Absence', 3], ['Payroll export', 3]]);
  });

  it('never counts a negative amount when a running total goes down', () => {
    store.record('s1', payload({ costUsd: 5, tokensIn: 500 }), noStory);
    store.record('s1', payload({ costUsd: 2, tokensIn: 100 }), noStory);
    expect(store.summary().providers[0]!.today.costUsd).toBeCloseTo(5);
    store.record('s1', payload({ costUsd: 3, tokensIn: 150 }), noStory);
    const { today } = store.summary().providers[0]!;
    expect(today.costUsd).toBeCloseTo(6);
    expect(today.byModel[0]!.tokensIn).toBe(550);
  });

  it('ignores a payload with no figures, without losing the baseline', () => {
    store.record('s1', payload({ costUsd: 2 }), noStory);
    store.record('s1', payload({ costUsd: null, tokensIn: null, tokensOut: null }), noStory);
    store.record('s1', payload({ costUsd: 3 }), noStory);
    expect(store.summary().providers[0]!.today.costUsd).toBeCloseTo(3);
  });

  it('puts what accrues after midnight on the new day', () => {
    now = at(2026, 11, 17, 23, 50);
    store.record('s1', payload({ costUsd: 4 }), noStory);
    now = at(2026, 11, 18, 0, 10);
    store.record('s1', payload({ costUsd: 5 }), noStory);
    const s = store.summary().providers[0]!;
    expect(s.today.costUsd).toBeCloseTo(1);
    expect(s.week.costUsd).toBeCloseTo(5);
  });

  it('ends each window exactly: the 8th and the 31st day back are out', () => {
    now = at(2026, 10, 18);
    store.record('day-30', payload({ costUsd: 100 }), noStory); // 30 days before the 17th: outside "30 days"
    now = at(2026, 10, 19);
    store.record('day-29', payload({ costUsd: 10 }), noStory); // inside
    now = at(2026, 11, 10);
    store.record('day-7', payload({ costUsd: 5 }), noStory); // 7 days before: outside "7 days"
    now = at(2026, 11, 11);
    store.record('day-6', payload({ costUsd: 1 }), noStory); // inside
    now = at(2026, 11, 17);
    const s = store.summary().providers[0]!;
    expect(s.week.costUsd).toBeCloseTo(1);
    expect(s.month.costUsd).toBeCloseTo(16);
  });

  describe('where clocks change for daylight saving', () => {
    let tz: string | undefined;
    beforeEach(() => {
      tz = process.env.TZ;
      process.env.TZ = 'Europe/Rome';
    });
    afterEach(() => {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    });

    it('does not count the 25-hour day twice', () => {
      now = at(2026, 10, 25, 12);
      store.record('s1', payload({ costUsd: 10 }), noStory);
      now = at(2026, 10, 25, 23, 30);
      expect(store.summary().providers[0]!.week.costUsd).toBeCloseTo(10);
      now = at(2026, 10, 27, 23, 30);
      expect(store.summary().providers[0]!.week.costUsd).toBeCloseTo(10);
    });

    it('does not skip the 23-hour day', () => {
      now = at(2027, 3, 28, 12);
      store.record('s1', payload({ costUsd: 10 }), noStory);
      now = at(2027, 3, 29, 0, 30);
      expect(store.summary().providers[0]!.week.costUsd).toBeCloseTo(10);
    });
  });

  it('covers 7 and 30 days including today, and nothing older', () => {
    now = at(2026, 10, 1);
    store.record('old', payload({ costUsd: 100 }), noStory);
    now = at(2026, 10, 25);
    store.record('mid', payload({ costUsd: 10 }), noStory);
    now = at(2026, 11, 11, 0, 30);
    store.record('edge', payload({ costUsd: 1 }), noStory);
    now = at(2026, 11, 17);
    store.record('new', payload({ costUsd: 0.5 }), noStory);
    const s = store.summary().providers[0]!;
    expect(s.today.costUsd).toBeCloseTo(0.5);
    expect(s.week.costUsd).toBeCloseTo(1.5);
    expect(s.month.costUsd).toBeCloseTo(11.5);
  });

  it('keeps the latest limit reading and when it was read', () => {
    const r5 = now + 3_600_000;
    const r7 = now + 3 * 86_400_000;
    store.record('s1', payload({ fiveHour: { usedPercentage: 58, resetsAt: r5 }, sevenDay: { usedPercentage: 31, resetsAt: r7 } }), noStory);
    now += 60_000;
    store.record('s2', payload({ fiveHour: { usedPercentage: 60, resetsAt: r5 }, sevenDay: { usedPercentage: 31, resetsAt: r7 } }), noStory);
    expect(accountsOf(store.summary())[0]).toMatchObject({ fiveHour: { usedPercentage: 60, resetsAt: r5 }, sevenDay: { usedPercentage: 31, resetsAt: r7 }, readAt: now });
  });

  it('keeps a Fable limit reading apart, through payloads without it and a restart', () => {
    const fable = { usedPercentage: 47, resetsAt: now + 3 * 86_400_000 };
    store.record('s1', payload({ fable }), noStory);
    now += 5000;
    store.record('s1', payload({ costUsd: 1, fiveHour: { usedPercentage: 10, resetsAt: now + 3_600_000 } }), noStory);
    expect(accountsOf(store.summary())[0]!.fable).toEqual(fable);
    expect(accountsOf(store.summary())[0]!.readAt).toBe(now);
    store.flush();
    expect(accountsOf(make().summary())[0]!.fable).toEqual(fable);
  });

  it('a summary without a Fable reading has no Fable limit at all', () => {
    store.record('s1', payload({ fiveHour: { usedPercentage: 10, resetsAt: now + 3_600_000 } }), noStory);
    expect(accountsOf(store.summary())[0]).not.toHaveProperty('fable');
  });

  it('a payload without limits does not erase the reading it had', () => {
    const r5 = now + 3_600_000;
    store.record('s1', payload({ fiveHour: { usedPercentage: 58, resetsAt: r5 } }), noStory);
    const readAt = now;
    now += 5000;
    store.record('s1', payload({ costUsd: 1 }), noStory);
    expect(accountsOf(store.summary())[0]).toMatchObject({ fiveHour: { usedPercentage: 58, resetsAt: r5 }, sevenDay: null, readAt });
  });

  it('is not fooled by a reading for a limit window that has already ended', () => {
    const live = { usedPercentage: 20, resetsAt: now + 4 * 3_600_000 };
    store.record('active', payload({ fiveHour: live }), noStory);
    const readAt = now;
    now += 60_000;
    // An idle session re-sends what it knew an hour ago.
    store.record('idle', payload({ fiveHour: { usedPercentage: 95, resetsAt: now - 3_600_000 } }), noStory);
    expect(accountsOf(store.summary())[0]).toMatchObject({ fiveHour: live, sevenDay: null, readAt });
  });

  it('prefers the reading of the later window over an earlier one', () => {
    const later = { usedPercentage: 5, resetsAt: now + 5 * 3_600_000 };
    store.record('a', payload({ fiveHour: later }), noStory);
    store.record('b', payload({ fiveHour: { usedPercentage: 90, resetsAt: now + 1 * 3_600_000 } }), noStory);
    expect(accountsOf(store.summary())[0]!.fiveHour).toEqual(later);
  });

  it('takes a new window once the stored one has ended', () => {
    store.record('a', payload({ fiveHour: { usedPercentage: 90, resetsAt: now + 1000 } }), noStory);
    now += 2000;
    const fresh = { usedPercentage: 3, resetsAt: now + 5 * 3_600_000 };
    store.record('a', payload({ fiveHour: fresh }), noStory);
    expect(accountsOf(store.summary())[0]!.fiveHour).toEqual(fresh);
  });

  it('cannot be made to alter every object in the process through a model or story name', () => {
    store.record('s1', payload({ costUsd: 5, modelId: '__proto__', modelName: 'evil' }), { storyId: 'constructor', storyName: 'evil story' });
    expect(({} as Record<string, unknown>).label).toBeUndefined();
    expect(({} as Record<string, unknown>).costUsd).toBeUndefined();
    const { today } = store.summary().providers[0]!;
    expect(today.costUsd).toBeCloseTo(5);
    expect(today.byModel).toEqual([{ key: '__proto__', label: 'evil', tokensIn: 0, tokensOut: 0, costUsd: 5 }]);
    expect(today.byStory.map((l) => [l.key, l.costUsd])).toEqual([['constructor', 5]]);
    store.flush();
    expect(make().summary().providers[0]!.today.costUsd).toBeCloseTo(5);
  });

  it('refuses an absurd jump instead of adding it to the totals', () => {
    store.record('s1', payload({ costUsd: 1 }), noStory);
    store.record('s1', payload({ costUsd: 1_000_000 }), noStory);
    store.record('s1', payload({ costUsd: 0 }), noStory);
    store.record('s1', payload({ costUsd: 1_000_000 }), noStory);
    expect(store.summary().providers[0]!.today.costUsd).toBeCloseTo(1);
    store.record('s1', payload({ costUsd: 1_000_000.5 }), noStory);
    expect(store.summary().providers[0]!.today.costUsd).toBeCloseTo(1.5);
    store.record('s2', payload({ tokensIn: 1e15 }), noStory);
    expect(store.summary().providers[0]!.today.byModel[0]!.tokensIn).toBe(0);
  });

  it('announces changes, and stays quiet when nothing changed', () => {
    let changes = 0;
    store.onChange(() => changes++);
    store.record('s1', payload({ costUsd: 1 }), noStory);
    store.record('s1', payload({ costUsd: 1 }), noStory);
    expect(changes).toBe(1);
    store.record('s1', payload({ costUsd: 1, fiveHour: { usedPercentage: 5, resetsAt: now + 1000 } }), noStory);
    expect(changes).toBe(2);
  });

  describe('per Claude account', () => {
    const work = { key: 'a:0123456789abcdef', label: 'Work' };
    const home = { key: 'a:fedcba9876543210', label: 'h…@example.com' };

    it('never mixes the limits of two accounts, whatever their reset times', () => {
      const w5 = { usedPercentage: 80, resetsAt: now + 1 * 3_600_000 };
      const h5 = { usedPercentage: 10, resetsAt: now + 4 * 3_600_000 };
      store.record('win', payload({ fiveHour: w5 }), { ...noStory, account: work });
      store.record('lin', payload({ fiveHour: h5 }), { ...noStory, account: home, wsl: true });
      const u = store.summary();
      expect(accountsOf(u).map((a) => [a.key, a.fiveHour])).toEqual(
        expect.arrayContaining([
          [work.key, w5],
          [home.key, h5],
        ]),
      );
      expect(u.providers[0]!.sessionAccounts).toEqual({ win: work.key, lin: home.key });
    });

    it('reads limits from a WSL session alone, and keeps them across a restart', () => {
      const r5 = { usedPercentage: 42, resetsAt: now + 2 * 3_600_000 };
      store.record('lin', payload({ costUsd: 1, fiveHour: r5 }), { ...noStory, wsl: true, account: home });
      store.flush();
      const again = make().summary();
      expect(accountsOf(again)).toEqual([{ key: home.key, label: home.label, fiveHour: r5, sevenDay: null, readAt: now }]);
      expect(again.providers[0]!.today.wsl!.costUsd).toBeCloseTo(1);
    });

    it('keeps no limits for a session that cannot say its account, nor for a key of the wrong shape', () => {
      store.record('s1', payload({ costUsd: 1, fiveHour: { usedPercentage: 5, resetsAt: now + 3_600_000 } }), anonymous);
      store.record('s2', payload({ fiveHour: { usedPercentage: 9, resetsAt: now + 3_600_000 } }), { ...noStory, account: { key: '__proto__', label: 'x' } });
      expect(accountsOf(store.summary())).toEqual([]);
      expect(store.summary().providers[0]!.sessionAccounts).toEqual({});
      // What it spent is counted all the same.
      expect(store.summary().providers[0]!.today.costUsd).toBeCloseTo(1);
    });

    it('keeps what a session spent when it goes on in a new process', () => {
      store.record('s', payload({ costUsd: 2 }), noStory);
      store.forgetSession('s', { keepSpent: true });
      expect(store.spent('s')).toBeCloseTo(2);
      store.record('s', payload({ costUsd: 0.5 }), noStory);
      expect(store.spent('s')).toBeCloseTo(2.5);
      store.forgetSession('s');
      expect(store.spent('s')).toBeNull();
    });

    it('drops limits saved before accounts were kept: whose they were is not known', () => {
      writeFileSync(file, JSON.stringify({ version: 2, days: {}, limits: { fiveHour: { usedPercentage: 50, resetsAt: now + 3_600_000 }, sevenDay: null, readAt: now } }));
      expect(accountsOf(make().summary())).toEqual([]);
    });

    it('forgets a session with its account', () => {
      store.record('s1', payload({ fiveHour: { usedPercentage: 5, resetsAt: now + 3_600_000 } }), { ...noStory, account: work });
      store.forgetSession('s1');
      expect(store.summary().providers[0]!.sessionAccounts).toEqual({});
      expect(accountsOf(store.summary())).toHaveLength(1);
    });
  });

  describe('what a session spent', () => {
    it('counts from where a continued conversation was, not its earlier runs', () => {
      store.record('s', payload({ costUsd: 5 }), { ...noStory, resumed: true });
      expect(store.spent('s')).toBe(0);
      store.record('s', payload({ costUsd: 5.4 }), { ...noStory, resumed: true });
      expect(store.spent('s')).toBeCloseTo(0.4);
    });

    it('counts a later run in the same shell from its own first report', () => {
      // `claude; exec bash`, then `claude -r B` in the shell kept open: B restores its totals.
      store.record('s', payload({ costUsd: 1 }), { ...noStory, run: 'r1' });
      store.record('s', payload({ costUsd: 1.2 }), { ...noStory, run: 'r1' });
      store.record('s', payload({ costUsd: 7 }), { ...noStory, run: 'r2' });
      expect(store.spent('s')).toBeCloseTo(1.2);
      store.record('s', payload({ costUsd: 7.5 }), { ...noStory, run: 'r2' });
      expect(store.spent('s')).toBeCloseTo(1.7);
      expect(store.summary().providers[0]!.today.costUsd).toBeCloseTo(1.7);
    });

    it('counts all of a later run that began a new conversation, what it spent before its first report included', () => {
      store.record('s', payload({ costUsd: 1 }), { ...noStory, run: 'r1' });
      store.noteRunStart('s', 'r2', true);
      store.record('s', payload({ costUsd: 0.3 }), { ...noStory, run: 'r2' });
      expect(store.spent('s')).toBeCloseTo(1.3);
      // A run that continued a conversation still counts from its first report.
      store.noteRunStart('s', 'r3', false);
      store.record('s', payload({ costUsd: 9 }), { ...noStory, run: 'r3' });
      expect(store.spent('s')).toBeCloseTo(1.3);
    });

    it('counts a fresh run from zero only once, even when a late report of the earlier run comes between', () => {
      store.record('s', payload({ costUsd: 1 }), { ...noStory, run: 'r1' });
      store.noteRunStart('s', 'r2', true);
      store.record('s', payload({ costUsd: 0.3 }), { ...noStory, run: 'r2' });
      expect(store.spent('s')).toBeCloseTo(1.3);
      // r1's last figures, sent before it ended, arrive late.
      store.record('s', payload({ costUsd: 1 }), { ...noStory, run: 'r1' });
      // r2's step across the late report (0.3 to 0.4) is lost on purpose: better than counting
      // its whole total a second time. The server drops such a late report before it gets here.
      store.record('s', payload({ costUsd: 0.4 }), { ...noStory, run: 'r2' });
      expect(store.spent('s')).toBeCloseTo(1.3);
    });

    it('does not mark a run fresh once it has reported, its hook arriving after its first report', () => {
      store.record('s', payload({ costUsd: 1 }), { ...noStory, run: 'r1' });
      store.record('s', payload({ costUsd: 0.3 }), { ...noStory, run: 'r2' });
      store.noteRunStart('s', 'r2', true);
      store.record('s', payload({ costUsd: 0.4 }), { ...noStory, run: 'r2' });
      store.record('s', payload({ costUsd: 1 }), { ...noStory, run: 'r1' });
      store.record('s', payload({ costUsd: 0.5 }), { ...noStory, run: 'r2' });
      expect(store.spent('s')).toBeCloseTo(1.1);
    });

    it('is the running total for a new session, and nothing before its first report', () => {
      expect(store.spent('n')).toBeNull();
      store.record('n', payload({ costUsd: 1.5 }), noStory);
      expect(store.spent('n')).toBeCloseTo(1.5);
    });
  });

  it('stops guarding a stretch counted live once no transcript that old is read', () => {
    store.record('s', payload({ costUsd: 1 }), { ...noStory, conversationId: 'c1' });
    store.flush();
    now += 32 * 86_400_000;
    store.record('t', payload({ costUsd: 1 }), noStory);
    store.flush();
    expect(JSON.parse(readFileSync(file, 'utf8')).live).toEqual({});
  });


  describe('on disk', () => {
    it('remembers amounts and limits across a restart', () => {
      store.record('s1', payload({ costUsd: 2, fiveHour: { usedPercentage: 58, resetsAt: now + 3_600_000 } }), { ...noStory, storyId: 'a', storyName: 'Payroll' });
      store.flush();
      const again = make();
      expect(again.summary().providers[0]!.today.costUsd).toBeCloseTo(2);
      expect(again.summary().providers[0]!.today.byStory[0]!.label).toBe('Payroll');
      expect(accountsOf(again.summary())[0]!.fiveHour).toEqual({ usedPercentage: 58, resetsAt: now + 3_600_000 });
    });

    it('starts from nothing and keeps a corrupt file aside', () => {
      writeFileSync(file, '{ broken');
      const s = make();
      expect(s.summary().providers[0]!.today.costUsd).toBe(0);
      s.record('s1', payload({ costUsd: 1 }), noStory);
      s.flush();
      expect(readFileSync(file + '.bad', 'utf8')).toBe('{ broken');
      expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(3);
    });

    it('sets aside a file from the older way of counting, so nothing is counted twice', () => {
      const old = JSON.stringify({ version: 1, days: { '2026-11-17': { models: { m: { label: 'M', costUsd: 9, tokensIn: 1, tokensOut: 1 } }, stories: {} } } });
      writeFileSync(file, old);
      const s = make();
      expect(s.summary().providers[0]!.today.costUsd).toBe(0);
      expect(readFileSync(file + '.old', 'utf8')).toBe(old);
    });

    it('does not overwrite a file written by a newer version', () => {
      const newer = JSON.stringify({ version: 99, something: 'else' });
      writeFileSync(file, newer);
      const s = make();
      s.record('s1', payload({ costUsd: 1 }), noStory);
      s.flush();
      expect(readFileSync(file + '.newer', 'utf8')).toBe(newer);
    });

    it('tolerates a file whose content has the wrong shape', () => {
      writeFileSync(file, JSON.stringify({ version: 3, days: 'x', files: [1, 2], names: 5, limits: 7 }));
      const s = make();
      expect(s.summary().providers[0]!.today.costUsd).toBe(0);
      s.record('s1', payload({ costUsd: 1 }), noStory);
      expect(s.summary().providers[0]!.today.costUsd).toBeCloseTo(1);
    });

    it('drops days older than 90 when it saves', () => {
      now = at(2026, 6, 1);
      store.record('ancient', payload({ costUsd: 9 }), noStory);
      now = at(2026, 11, 17);
      store.record('new', payload({ costUsd: 1 }), noStory);
      store.flush();
      const days = Object.keys(JSON.parse(readFileSync(file, 'utf8')).days);
      expect(days).toEqual(['2026-11-17']);
    });

    it('writes nothing until there is something to write', () => {
      store.flush();
      expect(existsSync(file)).toBe(false);
    });

    it('does not rewrite the file for reports that change nothing', () => {
      store.record('s1', payload({ costUsd: 1 }), noStory);
      store.flush();
      writeFileSync(file, 'marker');
      store.record('s1', payload({ costUsd: 1 }), noStory);
      store.flush();
      expect(readFileSync(file, 'utf8')).toBe('marker');
    });
  });
});

const CODEX: UsageProvider = {
  id: 'codex',
  label: 'Codex',
  reportsCost: false,
  about: 'Tokens Codex reported.',
  limits: [{ key: 'primary', label: 'Primary limit', short: 'Primary', hero: true }],
};

function codex(over: Partial<StatusReport> = {}): StatusReport {
  return { provider: 'codex', modelId: 'gpt-x', modelName: 'GPT X', costUsd: null, tokensIn: 0, tokensOut: 0, limits: {}, ...over };
}

describe('UsageStore with several providers', () => {
  const home = useTempHome();
  let now = 0;
  let file = '';
  const make = (): UsageStore => new UsageStore({ now: () => now, file, providers: [CLAUDE_USAGE, CODEX] });

  beforeEach(() => {
    now = at(2026, 11, 17);
    file = join(home.dir(), 'usage.json');
  });

  it('lists every provider, and marks as seen only those with something recorded', () => {
    const store = make();
    store.record('c1', codex({ tokensIn: 10, tokensOut: 2 }), noStory);
    expect(store.summary().providers.map((p) => [p.id, p.seen])).toEqual([['claude', false], ['codex', true]]);
  });

  it('gives no cost for a provider that reports none, even when a report carries one', () => {
    const store = make();
    store.record('c1', codex({ costUsd: 5, tokensIn: 10, tokensOut: 2 }), { storyId: 'a', storyName: 'Payroll' });
    const p = store.summary().providers.find((x) => x.id === 'codex')!;
    expect(p.today.costUsd).toBeNull();
    expect(p.today.tokensIn).toBe(10);
    expect(p.today.byModel.map((l) => [l.label, l.costUsd])).toEqual([['GPT X', null]]);
    expect(p.today.byStory.map((l) => [l.label, l.costUsd])).toEqual([['Payroll', null]]);
  });

  it('totals tokens of every provider seen, and cost only of those that report one', () => {
    const store = make();
    store.record('s1', payload({ costUsd: 2, tokensIn: 100, tokensOut: 10 }), { storyId: 'a', storyName: 'Payroll' });
    store.record('c1', codex({ tokensIn: 50, tokensOut: 5 }), { storyId: 'a', storyName: 'Payroll' });
    const { all } = store.summary();
    expect(all.scope).toEqual(['Claude Code', 'Codex']);
    expect(all.costScope).toEqual(['Claude Code']);
    expect(all.today).toMatchObject({ tokensIn: 150, tokensOut: 15 });
    expect(all.today.costUsd).toBeCloseTo(2);
    expect(all.today.byProvider.map((l) => [l.key, l.tokensIn, l.costUsd])).toEqual([['claude', 100, 2], ['codex', 50, null]]);
    expect(all.today.byStory.map((l) => [l.label, l.tokensIn, l.costUsd])).toEqual([['Payroll', 150, 2]]);
  });

  it('keeps the limits of each provider apart', () => {
    const store = make();
    store.record('s1', payload({ fiveHour: { usedPercentage: 40, resetsAt: now + 1000 } }), noStory);
    store.record('c1', codex({ limits: { primary: { usedPercentage: 90, resetsAt: now + 2000 } } }), noStory);
    const [claude, cx] = store.summary().providers;
    expect(claude!.limits.map((l) => [l.key, l.reading?.usedPercentage ?? null])).toEqual([['seven_day', null], ['five_hour', 40]]);
    expect(cx!.limits.map((l) => [l.key, l.reading?.usedPercentage ?? null])).toEqual([['primary', 90]]);
  });

  it('stores nothing of limits a provider does not declare, nor of providers it does not know', () => {
    const store = make();
    store.record('c1', codex({ limits: { five_hour: { usedPercentage: 10, resetsAt: now + 1000 } } }), noStory);
    store.record('x1', { ...codex({ tokensIn: 7, limits: { primary: { usedPercentage: 3, resetsAt: now + 1000 } } }), provider: 'unknown' }, noStory);
    store.applyScan('unknown', join(home.dir(), 'x.jsonl'), { offset: 1, lastAt: now, models: {} }, [{ at: now, modelId: 'm', costUsd: 1, tokensIn: 9, tokensOut: 1 }], noStory);
    const u = store.summary();
    expect(u.providers.find((p) => p.id === 'codex')!.limits.map((l) => l.key)).toEqual(['primary']);
    expect(u.providers.find((p) => p.id === 'codex')!.seen).toBe(false);
    expect(u.providers.find((p) => p.id === 'codex')!.limitsReadAt).toBeNull();
    expect(u.all.today.tokensIn).toBe(0);
    expect(store.fileState(join(home.dir(), 'x.jsonl'))).toBeNull();
    store.flush();
    // Nothing worth saving was recorded, so nothing was saved.
    expect(existsSync(file)).toBe(false);
    store.record('s1', payload({ costUsd: 1, tokensIn: 5 }), noStory);
    store.flush();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(Object.keys(saved.days['2026-11-17'])).toEqual(['claude']);
    expect(Object.keys(saved.limits)).toEqual([]);
    expect(JSON.stringify(saved)).not.toContain('unknown');
  });

  it('shows no cost for an area used only by a provider that reports none', () => {
    const store = make();
    store.record('s1', payload({ costUsd: 2, tokensIn: 100 }), { storyId: 'a', storyName: 'Payroll' });
    store.record('c1', codex({ tokensIn: 50 }), { storyId: 'b', storyName: 'Absences' });
    const { all } = store.summary();
    expect(all.today.byStory.map((l) => [l.label, l.tokensIn, l.costUsd])).toEqual([['Payroll', 100, 2], ['Absences', 50, null]]);
  });

  it("labels an area with its newest name, whichever provider reported it", () => {
    const store = make();
    now = at(2026, 11, 16);
    store.record('s1', payload({ costUsd: 1, tokensIn: 5 }), { storyId: 'a', storyName: 'Old name' });
    now = at(2026, 11, 17);
    store.record('c1', codex({ tokensIn: 5 }), { storyId: 'a', storyName: 'New name' });
    expect(store.summary().all.week.byStory.map((l) => l.label)).toEqual(['New name']);
  });

  it('forgets limit readings long past their reset, so a provider unused for a month is no longer seen', () => {
    const store = make();
    store.record('c1', codex({ limits: { primary: { usedPercentage: 50, resetsAt: now + 1000 } } }), noStory);
    expect(store.summary().providers[1]!.seen).toBe(true);
    now += 40 * 86_400_000;
    expect(store.summary().providers[1]!.seen).toBe(false);
    store.flush();
    expect(JSON.parse(readFileSync(file, 'utf8')).limits).toEqual({});
    expect(make().summary().providers[1]!.limits[0]!.reading).toBeNull();
  });

  it('does not let a conversation of one provider hide the amounts of another with the same id', () => {
    const store = make();
    store.record('s1', payload({ costUsd: 5, tokensIn: 100 }), { ...noStory, conversationId: 'same' });
    const scan = { offset: 1, lastAt: now, models: {} };
    store.applyScan('codex', join(home.dir(), 'c.jsonl'), scan, [{ at: now, modelId: 'gpt-x', costUsd: 5, tokensIn: 40, tokensOut: 4 }], noStory, 'same', [{ before: 0, after: 5 }]);
    expect(store.summary().providers[1]!.today.tokensIn).toBe(40);
    store.flush();
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).live)).toEqual(['claude:same']);
  });

  it('reads a conversation span saved before the key named the provider as Claude Code\'s', () => {
    writeFileSync(file, JSON.stringify({ version: 3, days: {}, limits: {}, files: {}, names: {}, live: { old: { from: 0, to: 5 } } }));
    const store = make();
    store.applyScan('claude', join(home.dir(), 'c.jsonl'), { offset: 1, lastAt: now, models: {} }, [{ at: now, modelId: 'claude-opus', costUsd: 5, tokensIn: 40, tokensOut: 4 }], noStory, 'old', [{ before: 0, after: 5 }]);
    expect(store.summary().providers[0]!.today.tokensIn).toBe(0);
  });

  it('reads a version 2 file as Claude Code figures, limits included, and saves it as version 3', () => {
    const r5 = now + 3_600_000;
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        days: { '2026-11-17': { models: { 'claude-opus': { label: 'Opus', costUsd: 4, tokensIn: 30, tokensOut: 3 } }, stories: { a: { label: 'Payroll', costUsd: 4, tokensIn: 30, tokensOut: 3 } } } },
        accounts: { 'a:1111111111111111': { label: 'Me', fiveHour: { usedPercentage: 58, resetsAt: r5 }, sevenDay: null, readAt: now } },
        files: {},
        names: {},
      }),
    );
    const store = make();
    const u = store.summary();
    const claude = u.providers.find((p) => p.id === 'claude')!;
    expect(claude.seen).toBe(true);
    expect(claude.today.costUsd).toBeCloseTo(4);
    expect(claude.today.byModel.map((l) => l.label)).toEqual(['Opus']);
    expect(claude.today.byStory.map((l) => l.label)).toEqual(['Payroll']);
    expect(accountsOf(u)).toEqual([{ key: 'a:1111111111111111', label: 'Me', fiveHour: { usedPercentage: 58, resetsAt: r5 }, sevenDay: null, readAt: now }]);
    expect(u.providers.find((p) => p.id === 'codex')!.seen).toBe(false);
    store.flush();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.version).toBe(3);
    expect(Object.keys(saved.days['2026-11-17'])).toEqual(['claude']);
    expect(make().summary().providers[0]!.today.costUsd).toBeCloseTo(4);
  });
});

describe('ActivityMeter', () => {
  it('reports the bytes printed in the last second, per session', () => {
    let now = 10_000;
    const m = new ActivityMeter(() => now);
    m.add('a', 100);
    now += 400;
    m.add('a', 50);
    m.add('b', 7);
    expect(m.rates()).toEqual({ a: 150, b: 7 });
    now += 700;
    expect(m.rates()).toEqual({ a: 50, b: 7 });
    now += 400;
    expect(m.rates()).toEqual({});
  });

  it('stays small and quick however long nobody asks for the rates', () => {
    let now = 0;
    const m = new ActivityMeter(() => now);
    // Hours of output with no browser connected: nothing reads the rates meanwhile.
    for (let i = 0; i < 300_000; i++) {
      now += 50;
      m.add('a', 10);
    }
    expect(m.sampleCount()).toBeLessThan(100);
    const started = Date.now();
    expect(m.rates()).toEqual({ a: 200 });
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('forgets a session', () => {
    const m = new ActivityMeter(() => 0);
    m.add('a', 5);
    m.forget('a');
    expect(m.rates()).toEqual({});
  });

});
