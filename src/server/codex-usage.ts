import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LimitReading } from '../shared/types.js';
import type { FileState, LimitScan, ModelTotals, ScannedAmount, ScanResult, UsageFileSource, UsageProvider } from './usage.js';
import { listFiles } from './usage-scanner.js';

// The Codex CLI's usage source. Codex writes every conversation to a "rollout" file under
// $CODEX_HOME/sessions (~/.codex by default), in dated folders, named after the conversation.
// After each model response it writes a token_count event holding the running token totals of
// the conversation and, with a ChatGPT plan, the plan's limits as they stand; the model in use
// is named by the turn_context line of each turn. Codex reports no cost.
//
// The format is not a documented contract: only the lines named above are read, every value
// is checked, and anything else is skipped. Only this file knows it.

export const CODEX_USAGE: UsageProvider = {
  id: 'codex',
  label: 'Codex CLI',
  reportsCost: false,
  about:
    'Tokens of the Codex CLI on this machine, read from the conversation files Codex keeps, whoever started it. ' +
    'Codex reports no cost. Its limits are those of your ChatGPT plan, as Codex last saw them.',
  limits: [
    { key: 'seven_day', label: 'Weekly limit', short: 'Weekly', hero: false },
    { key: 'five_hour', label: '5-hour limit', short: '5-hour', hero: true },
  ],
};

export function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

const ROLLOUT = /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
/** Where the kind of a line is said: near its start, so a long line is not parsed for nothing. */
const HEAD = 200;
const MAX_TOTAL_TOKENS = 1e13;
const MAX_MODEL_ID = 100;
/** The running totals of a conversation are kept under this key of FileState.models. */
const TOTAL = 'total';
/** Codex's limit windows, by their length in minutes, as the keys of CODEX_USAGE.limits. */
const WINDOWS: Record<number, string> = { 300: 'five_hour', 10080: 'seven_day' };
/** Older files do not give the length: the primary window was the 5-hour one. */
const SLOTS: Record<string, string> = { primary: 'five_hour', secondary: 'seven_day' };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const num = (v: unknown, max: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null);

/** Running totals of a token_count event. Cached input is part of the input, so not added. */
function totalsOf(info: unknown): ModelTotals | null {
  if (!isRecord(info) || !isRecord(info.total_token_usage)) return null;
  const u = info.total_token_usage;
  const tokensIn = num(u.input_tokens, MAX_TOTAL_TOKENS);
  const tokensOut = num(u.output_tokens, MAX_TOTAL_TOKENS);
  return tokensIn === null || tokensOut === null ? null : { costUsd: 0, tokensIn, tokensOut };
}

/** One limit window of a token_count event, under the key of the provider's limit. */
function windowOf(v: unknown, slot: string, at: number): [string, LimitReading] | null {
  if (!isRecord(v)) return null;
  const pct = num(v.used_percent, 1000);
  const minutes = num(v.window_minutes, 1e7);
  const key = minutes !== null ? WINDOWS[minutes] : SLOTS[slot];
  if (pct === null || !key) return null;
  // Either a moment (in seconds, or milliseconds) or a delay from the time of the line.
  const resetsAt = num(v.resets_at, 1e14);
  const resetsIn = num(v.resets_in_seconds, 1e9);
  const resets = resetsAt !== null ? (resetsAt < 1e12 ? resetsAt * 1000 : resetsAt) : resetsIn !== null ? at + resetsIn * 1000 : null;
  return resets === null ? null : [key, { usedPercentage: Math.min(100, pct), resetsAt: resets }];
}

/** Reads complete lines of a rollout file, continuing from an earlier state. */
export function scanCodexText(text: string, prev: FileState, fallbackAt: number): ScanResult {
  const models = Object.assign(Object.create(null) as Record<string, ModelTotals>, prev.models);
  let lastAt = prev.lastAt;
  let modelId = prev.modelId;
  const amounts: ScannedAmount[] = [];
  let limits: LimitScan | null = null;

  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end);
    start = end + 1;
    const head = line.slice(0, HEAD);
    if (!head.includes('"type":"turn_context"') && !head.includes('"type":"token_count"')) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(o) || !isRecord(o.payload)) continue;
    const t = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
    if (!Number.isNaN(t)) lastAt = t;
    const at = lastAt || fallbackAt;
    const p = o.payload;

    if (o.type === 'turn_context') {
      if (typeof p.model === 'string' && p.model && p.model.length <= MAX_MODEL_ID) modelId = p.model;
      continue;
    }
    if (o.type !== 'event_msg' || p.type !== 'token_count') continue;
    const now = totalsOf(p.info);
    if (now) {
      const was = models[TOTAL] ?? { costUsd: 0, tokensIn: 0, tokensOut: 0 };
      // A total lower than the last one is a count that started again from zero.
      const step = (a: number, b: number): number => (a >= b ? a - b : a);
      const tokensIn = step(now.tokensIn, was.tokensIn);
      const tokensOut = step(now.tokensOut, was.tokensOut);
      models[TOTAL] = now;
      if (tokensIn > 0 || tokensOut > 0) amounts.push({ at, modelId: modelId ?? 'unknown', costUsd: 0, tokensIn, tokensOut });
    }
    if (isRecord(p.rate_limits)) {
      const readings = Object.create(null) as Record<string, LimitReading>;
      for (const slot of ['primary', 'secondary']) {
        const w = windowOf(p.rate_limits[slot], slot, at);
        if (w) readings[w[0]] = w[1];
      }
      if (Object.keys(readings).length > 0) limits = { readings, at };
    }
  }
  return { state: { offset: prev.offset, lastAt, models, ...(modelId ? { modelId } : {}) }, amounts, limits };
}

/** Codex's conversation files, as a usage source: sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl. */
export function codexSessions(dir: () => string = () => join(codexHome(), 'sessions')): UsageFileSource {
  return {
    provider: CODEX_USAGE.id,
    list: () => listFiles(dir(), 3, (name) => ROLLOUT.exec(name)?.[1]?.toLowerCase()),
    scan: scanCodexText,
  };
}
