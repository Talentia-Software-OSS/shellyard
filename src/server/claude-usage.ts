import { CLAUDE_LIMITS } from '../shared/claude-limits.js';
import type { LimitReading } from '../shared/types.js';
import type { StatusReport, UsageProvider } from './usage.js';

// Claude Code's usage source. Each session ShellYard starts has a status-line command that
// forwards Claude Code's status payload: the plan limits, and running totals for the session
// (its estimated cost, its tokens, the model in use). Costs of every Claude Code session on
// the machine are also read from its transcripts (transcript-usage.ts). Only this file and
// that one know Claude Code's formats.

export const CLAUDE_USAGE: UsageProvider = {
  id: 'claude',
  label: 'Claude Code',
  reportsCost: true,
  about:
    'What Claude Code use on this machine would cost at API prices, as estimated by Claude Code. Sessions running here are counted as they go; ' +
    'sessions in other windows are added when they end. On a subscription you are not billed this.',
  limits: CLAUDE_LIMITS,
  // Plan limits belong to a Claude account (see accounts.ts): two accounts never share a reading,
  // and a session that cannot say its account has its limits left out.
  accountKey: /^(a|loc):[0-9a-f]{16}$/,
};

const MAX_NAME = 100;
const MAX_AMOUNT = 1e12;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const amount = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_AMOUNT ? v : null);
const text = (v: unknown): string | null => (typeof v === 'string' && v ? v.slice(0, MAX_NAME) : null);

function reading(v: unknown): LimitReading | null {
  if (!isRecord(v)) return null;
  const pct = typeof v.used_percentage === 'number' && Number.isFinite(v.used_percentage) && v.used_percentage >= 0 ? Math.min(100, v.used_percentage) : null;
  // A time, not an amount: bounded separately (well past any real date, in either unit).
  const resets = typeof v.resets_at === 'number' && Number.isFinite(v.resets_at) && v.resets_at >= 0 && v.resets_at <= 1e14 ? v.resets_at : null;
  if (pct === null || resets === null) return null;
  // Claude Code sends seconds; anything already this large is milliseconds.
  return { usedPercentage: pct, resetsAt: resets < 1e12 ? resets * 1000 : resets };
}

/** At most this many per-model rows are looked at: the list comes from a hosted session. */
const MAX_MODEL_ROWS = 20;

/**
 * Fable's weekly limit, if the payload carries one. Claude Code names its per-model weekly
 * windows `rate_limits.model_scoped`, rows labelled by the server (for instance "Fable"), in
 * its SDK usage reply; its status line sends only five_hour and seven_day today. Should the
 * status line gain those rows, they are read here, in the status line's own units
 * (used_percentage, resets_at in seconds), and anything else is left alone rather than guessed.
 */
function fableReading(rows: unknown): LimitReading | null {
  if (!Array.isArray(rows)) return null;
  for (const row of rows.slice(0, MAX_MODEL_ROWS)) {
    if (!isRecord(row) || typeof row.display_name !== 'string' || !/\bfable\b/i.test(row.display_name.slice(0, MAX_NAME))) continue;
    const r = reading(row);
    if (r) return r;
  }
  return null;
}

/** Picks out, and checks, the parts of Claude Code's status payload that are used here. */
export function parseClaudeStatus(body: unknown): StatusReport | null {
  if (!isRecord(body)) return null;
  const model = isRecord(body.model) ? body.model : {};
  const cost = isRecord(body.cost) ? body.cost : {};
  const context = isRecord(body.context_window) ? body.context_window : {};
  const limits = isRecord(body.rate_limits) ? body.rate_limits : {};
  const fable = fableReading(limits.model_scoped);
  return {
    provider: CLAUDE_USAGE.id,
    modelId: text(model.id),
    modelName: text(model.display_name),
    costUsd: amount(cost.total_cost_usd),
    tokensIn: amount(context.total_input_tokens),
    tokensOut: amount(context.total_output_tokens),
    limits: { five_hour: reading(limits.five_hour), seven_day: reading(limits.seven_day), ...(fable && { fable }) },
  };
}
