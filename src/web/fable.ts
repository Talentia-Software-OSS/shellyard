import type { UsageLine, UsagePeriod } from '../shared/types.js';

// Fable's part of the usage. On Claude plans Fable is counted against a weekly limit of its
// own, so how much of the work went to it is worth seeing apart from the other models. It is
// worked out from the per-model amounts already kept, so it needs nothing new from the server.

/** Whether a model row is a Fable model: by its id ("claude-fable-5-2") or its name ("Fable 5.2"). */
export function isFable(line: Pick<UsageLine, 'key' | 'label'>): boolean {
  return /(^|[^a-z])fable([^a-z]|$)/i.test(line.key) || /\bfable\b/i.test(line.label);
}

export interface FableShare {
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  /** Fable's part of the period's estimated cost, 0 to 1; 0 when nothing was spent. */
  costShare: number;
  /** Fable's part of all tokens (in and out) of the period, 0 to 1. */
  tokenShare: number;
  /** The Fable models used, most expensive first, as the period lists them. */
  models: UsageLine[];
}

/** Fable's totals and share in one period; null when no Fable model was used in it. */
export function fableShare(period: Pick<UsagePeriod, 'costUsd' | 'byModel'>): FableShare | null {
  const models = period.byModel.filter(isFable);
  if (models.length === 0) return null;
  const sum = (lines: UsageLine[], pick: (l: UsageLine) => number): number => lines.reduce((s, l) => s + (Number.isFinite(pick(l)) ? pick(l) : 0), 0);
  const costUsd = sum(models, (l) => l.costUsd ?? 0);
  const tokensIn = sum(models, (l) => l.tokensIn);
  const tokensOut = sum(models, (l) => l.tokensOut);
  const allCost = sum(period.byModel, (l) => l.costUsd ?? 0);
  const allTokens = sum(period.byModel, (l) => l.tokensIn + l.tokensOut);
  const ratio = (part: number, whole: number): number => (whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0);
  return { costUsd, tokensIn, tokensOut, costShare: ratio(costUsd, allCost), tokenShare: ratio(tokensIn + tokensOut, allTokens), models };
}

/** A share as a whole percentage, with "<1%" so that a little use never reads as none. */
export function shareLabel(share: number): string {
  if (!(share > 0)) return '0%';
  if (share < 0.01) return '<1%';
  return `${Math.round(share * 100)}%`;
}
