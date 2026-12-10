import { CLAUDE_LIMITS } from '../shared/claude-limits.js';
import type { AccountLimits, LimitReading, ProviderUsage, UsageSummary } from '../shared/types.js';

// The arithmetic behind the dials. Kept free of the DOM so that it can be tested.

/** A dial sweeps 240 degrees: straight up is the middle of the scale. */
const SWEEP_HALF = 120;

/** Needle rotation in degrees: -120 at zero, +120 at full scale. */
export function needleAngle(value: number, max: number): number {
  if (!(max > 0) || Number.isNaN(value)) return -SWEEP_HALF;
  const fraction = Math.min(1, Math.max(0, value / max));
  return -SWEEP_HALF + fraction * 2 * SWEEP_HALF;
}

export type Zone = 'ok' | 'warn' | 'danger';

export function zoneOf(pct: number): Zone {
  if (pct >= 90) return 'danger';
  if (pct >= 70) return 'warn';
  return 'ok';
}

/** Two units at most: "45s", "5m", "1h 12m", "3d 4h". */
export function durationLabel(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (!(seconds > 0)) return 'now';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export interface LimitDisplay {
  /** "expired": the limit has reset since the reading, so the figure no longer holds. */
  state: 'no-data' | 'expired' | 'ok';
  pct: number;
  resetsIn: string;
  /** When it resets, as a time of day ("15:00"), with the day when it is not today ("Tue 09:00"). */
  resetsAt: string;
  age: string;
}

/** A time as a clock shows it, the weekday added when it is not today. In the page's own locale. */
export function clockLabel(ms: number, now: number, locale?: string): string {
  const at = new Date(ms);
  const time = at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === new Date(now).toDateString()) return time;
  return `${at.toLocaleDateString(locale, { weekday: 'short' })} ${time}`;
}

/**
 * The account of a provider whose limits to show: the one the session looked at reports with,
 * else (no session, or one that has said nothing yet) the one read most recently. A session
 * whose account has no reading yet gets none: another account's figures are never shown for it.
 */
export function accountFor(usage: Pick<ProviderUsage, 'accounts' | 'sessionAccounts'> | null, sessionId?: string | null): AccountLimits | null {
  if (!usage || usage.accounts.length === 0) return null;
  const key = sessionId ? usage.sessionAccounts[sessionId] : undefined;
  if (key) return usage.accounts.find((a) => a.key === key) ?? null;
  return usage.accounts[0]!;
}

/** What a limit dial should show, given the last reading and how old it is. */
export function limitDisplay(reading: LimitReading | null, readAt: number | null, now: number): LimitDisplay {
  if (!reading) return { state: 'no-data', pct: 0, resetsIn: '', resetsAt: '', age: '' };
  const elapsed = readAt === null ? '' : durationLabel(now - readAt);
  const age = elapsed === '' ? '' : elapsed === 'now' ? 'just now' : `${elapsed} ago`;
  if (reading.resetsAt <= now) return { state: 'expired', pct: 0, resetsIn: '', resetsAt: '', age };
  return {
    state: 'ok',
    pct: Math.round(Math.min(100, Math.max(0, reading.usedPercentage))),
    resetsIn: durationLabel(reading.resetsAt - now),
    resetsAt: clockLabel(reading.resetsAt, now),
    age,
  };
}

const REV_FULL_SCALE = 20_000;

/**
 * Where a rev counter's needle sits (0 to 1) for an output rate in bytes per second.
 * Logarithmic: a prompt echoing a few characters must be visible, and a build scrolling
 * past must not pin the needle for everything above it.
 */
export function revLevel(bytesPerSecond: number): number {
  if (!(bytesPerSecond > 0)) return 0;
  return Math.min(1, Math.log10(1 + bytesPerSecond) / Math.log10(1 + REV_FULL_SCALE));
}

export function formatUsd(v: number): string {
  const safe = Number.isFinite(v) && v > 0 ? v : 0;
  if (safe >= 1000) return `$${Math.round(safe).toLocaleString('en-US')}`;
  return `$${safe.toFixed(2)}`;
}

export function formatTokens(v: number): string {
  const safe = Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  if (safe < 1000) return String(safe);
  if (safe < 999_950) return `${(safe / 1000).toFixed(1)}k`;
  return `${(safe / 1_000_000).toFixed(1)}M`;
}

/** One entry per character, each of which becomes a rolling column. */
export function odometerDigits(text: string): string[] {
  return [...text];
}

/** A cost, or "not reported" for a provider that gives none: never shown as $0.00. */
export function formatCost(v: number | null): string {
  return v === null ? 'not reported' : formatUsd(v);
}

const NO_FIGURES = { costUsd: 0, tokensIn: 0, tokensOut: 0, byModel: [], byStory: [] };

/** Whether a reading is of a window still open: one that has ended says nothing about the limit now. */
const open = (l: { reading: LimitReading | null }, now: number): boolean => l.reading !== null && l.reading.resetsAt > now;

/**
 * What to draw until the first usage message arrives: the main provider's limits (Claude
 * Code's plan) with no readings, so the dials read "no data" as they do when it has none.
 */
export const PENDING_PROVIDER: ProviderUsage = {
  id: '',
  label: 'Claude Code',
  reportsCost: true,
  about: '',
  seen: false,
  limits: CLAUDE_LIMITS.filter((l) => !l.optional).map((l) => ({ ...l, reading: null })),
  limitsReadAt: null,
  accounts: [],
  sessionAccounts: {},
  today: NO_FIGURES,
  week: NO_FIGURES,
  month: NO_FIGURES,
};

/**
 * The provider whose limits the header shows: the first with a reading of a window still
 * open, else the main one. A reading whose window has ended says nothing about the limit now.
 */
export function limitsProvider(u: UsageSummary | null, now: number): ProviderUsage {
  if (!u) return PENDING_PROVIDER;
  return u.providers.find((p) => p.limits.some((l) => open(l, now)) || p.accounts.some((a) => a.limits.some((l) => open(l, now)))) ?? u.providers[0] ?? PENDING_PROVIDER;
}
