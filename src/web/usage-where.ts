import type { UsageLine, UsagePeriod } from '../shared/types.js';

// Where Claude Code ran: on the machine itself (Windows, when there is a WSL to tell it from) or
// inside WSL. The server keeps the WSL part of each amount apart; what is left is the machine's.
// The choice is offered only when both have something to show: with one alone it would be a
// switch between the same table twice and an empty one.

export type Where = 'all' | 'host' | 'wsl';
/** What the places are told apart over: a period's amounts, without needing its token totals. */
export type Places = Pick<UsagePeriod, 'costUsd' | 'byModel' | 'byStory' | 'wsl'>;
export type Breakdown = Pick<UsagePeriod, 'costUsd' | 'byModel' | 'byStory'>;

const EMPTY: Breakdown = { costUsd: 0, byModel: [], byStory: [] };
/** Below this an amount is what is left of a subtraction of two sums, not a spending. */
const NOTHING = 1e-9;

/** The lines with another set taken out of them, line by line; a line left with nothing is dropped. */
function without(all: UsageLine[], part: UsageLine[]): UsageLine[] {
  const taken = new Map(part.map((l) => [l.key, l]));
  return all
    .map((l) => {
      const t = taken.get(l.key);
      if (!t) return l;
      // A tool that reports no cost has none to take out either.
      const costUsd = l.costUsd === null ? null : Math.max(0, l.costUsd - (t.costUsd ?? 0));
      return { ...l, tokensIn: Math.max(0, l.tokensIn - t.tokensIn), tokensOut: Math.max(0, l.tokensOut - t.tokensOut), costUsd };
    })
    .filter((l) => (l.costUsd ?? 0) > NOTHING || l.tokensIn > 0 || l.tokensOut > 0)
    .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0) || (a.costUsd === null && b.costUsd === null ? b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut) : 0) || a.label.localeCompare(b.label));
}

/** The amounts of a period for one place, with the lines as the tables show them. */
export function breakdownFor(period: Places, where: Where): Breakdown {
  if (where === 'all') return period;
  if (where === 'wsl') return period.wsl ?? EMPTY;
  if (!period.wsl) return period;
  const byModel = without(period.byModel, period.wsl.byModel);
  return { costUsd: period.costUsd === null ? null : byModel.reduce((sum, l) => sum + (l.costUsd ?? 0), 0), byModel, byStory: without(period.byStory, period.wsl.byStory) };
}

/**
 * Whether there is a choice to offer: both the machine itself and WSL have amounts in the
 * period looked at (the longest one shown, so that the choice does not come and go with the
 * period chosen).
 */
export function hasBothPlaces(period: Places): boolean {
  return !!period.wsl && period.wsl.byModel.length > 0 && breakdownFor(period, 'host').byModel.length > 0;
}
