import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { AccountLimits, CombinedPeriod, LimitReading, ProviderUsage, UsageLimit, UsageLine, UsagePeriod, UsageSummary } from '../shared/types.js';
import { USAGE_PROVIDERS } from './usage-providers.js';

// Usage is what each AI tool itself reports, kept per provider. A provider's usage source reads
// the tool's own files or payloads and hands this store amounts (time, model, tokens, cost if
// the tool gives one) and limit readings; this store never reads a tool's format. Running
// totals of a session are turned into amounts per day, attributed to the model and the story
// of the moment.
//
// Reports arrive from hosted sessions, which are trusted only as far as the hook token goes:
// every value is bounded, and names are never used as keys of ordinary objects.

/** What a provider is, as far as usage goes. */
export interface UsageProvider {
  id: string;
  label: string;
  /** Whether it reports a cost. If not, its cost shows as "not reported", never 0. */
  reportsCost: boolean;
  /** Where its figures come from, for the Usage view. */
  about: string;
  /** Its limits, in the order they are shown. */
  limits: Array<{ key: string; label: string; short: string; hero: boolean; optional?: boolean }>;
  /**
   * Set when its limits belong to accounts (Claude plans): the shape of a key that names one.
   * Limits are kept only for a report that names its account with such a key, since put
   * anywhere else they could be another account's.
   */
  accountKey?: RegExp;
}

/** One report of a running session: its running totals, and its limits as they stand. */
export interface StatusReport {
  provider: string;
  modelId: string | null;
  modelName: string | null;
  costUsd: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  /** By the key of the provider's limit. A limit not reported is absent or null. */
  limits: Record<string, LimitReading | null>;
}

/** What a report is set in: the area it counts for, and where and as whom the session runs. */
export interface ReportContext {
  storyId: string | null;
  storyName: string | null;
  resumed?: boolean;
  conversationId?: string | null;
  /** Whether the session runs inside WSL: counted a second time apart, to tell the places. */
  wsl?: boolean;
  /** The account the session is logged in to; null when it could not say. */
  account?: { key: string; label: string } | null;
  /** The run of the tool that sent the report (SHELLYARD_RUN), when it says. */
  run?: string | null;
}

/**
 * Version 3: amounts and limits per provider, limits per account where a provider has them.
 * Version 2 had amounts and accounts for Claude Code only and is read as such; version 1
 * counted Claude Code's costs another way and is set aside.
 */
const FILE_VERSION = 3;
const DAY_MS = 86_400_000;
/** What a version 2 file holds: Claude Code's figures, and its plan limits per account. */
const V2_PROVIDER = 'claude';
const V2_LIMITS = { fiveHour: 'five_hour', sevenDay: 'seven_day', fable: 'fable' } as const;
/** The account of a provider whose limits belong to none. */
const NO_ACCOUNT = '';
/** Accounts kept with their limits per provider; more than this many is not one person's machine. */
const MAX_ACCOUNTS = 8;
/** An account whose readings all ended this long ago is forgotten, unless a session uses it. */
const ACCOUNT_KEEP_MS = 7 * DAY_MS;
/** A stretch counted live is guarded this long: transcripts older than that are not read (see transcript-usage.ts). */
const LIVE_KEEP_MS = 31 * DAY_MS;
const KEEP_DAYS = 90;
const SEEN_DAYS = 30;
const SAVE_DELAY_MS = 5000;
const NO_STORY_LABEL = 'No area';
const MAX_NAME = 100;
const MAX_AMOUNT = 1e12;
/** More than this between two reports of one session is not usage, it is a broken counter. */
const MAX_COST_STEP = 1000;
const MAX_TOKEN_STEP = 1e9;

interface Amounts {
  label: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

type Dict<T> = Record<string, T>;
/** A dictionary with no prototype, so a key such as "__proto__" is just a key. */
const dict = <T>(): Dict<T> => Object.create(null) as Dict<T>;

interface Bucket {
  models: Dict<Amounts>;
  stories: Dict<Amounts>;
  /** The part of the two above that sessions inside WSL account for; absent when there is none. */
  wsl?: { models: Dict<Amounts>; stories: Dict<Amounts> };
}

/** A day's amounts, by provider. */
type Day = Dict<Bucket>;

/** The readings of one account of a provider (see NO_ACCOUNT), by the key of the limit. */
interface Limits {
  label: string;
  readings: Dict<LimitReading>;
  readAt: number | null;
}

export interface ModelTotals {
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
}

/** How far a file has been read, and the running totals it had reached. */
export interface FileState {
  offset: number;
  /** Time of the last message line read, to date what follows. */
  lastAt: number;
  models: Record<string, ModelTotals>;
  /** The model in use as last read, for formats that name it apart from the amounts. */
  modelId?: string;
}

/** The move of a conversation's running cost made by the step an amount belongs to. */
export interface CostSpan {
  before: number;
  after: number;
}

/** Something spent, as found in a provider's files. */
export interface ScannedAmount {
  at: number;
  modelId: string;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
}

/** What a read of the complete lines of a provider's file found. */
export interface ScanResult {
  /** Where to continue from; its offset is set by the reader. */
  state: FileState;
  amounts: ScannedAmount[];
  /** For each amount, the move of the running cost it belongs to (only for a source with live reports too). */
  spans?: CostSpan[];
  /** The limits as the file last stated them, and when; null if it stated none. */
  limits?: LimitScan | null;
}

export interface LimitScan {
  /** By the key of the provider's limit. */
  readings: Record<string, LimitReading>;
  /** When the tool read them (milliseconds since the epoch). */
  at: number;
}

/** A file in which a provider keeps what it spent, usually one per conversation. */
export interface UsageFile {
  file: string;
  /** The conversation it holds, when known: its amounts go to that conversation's story. */
  id: string | null;
  size: number;
  mtimeMs: number;
}

/**
 * Where a provider's usage is read from on disk. The scanner (usage-scanner.ts) lists the
 * files, reads only what was added since the last time, in complete lines, and hands them to
 * scan; the store keeps the point reached. Everything about the tool's format is in scan.
 */
export interface UsageFileSource {
  /** The provider the amounts belong to (UsageProvider.id). */
  provider: string;
  /** The files worth reading: written in the last month. Never throws; none when the tool never ran. */
  list(): Promise<UsageFile[]>;
  /**
   * Reads complete lines (text ends with a line break), continuing from `prev`. `fallbackAt`
   * dates amounts found before any dated line. Must skip, never throw on, what it does not know.
   */
  scan(text: string, prev: FileState, fallbackAt: number): ScanResult;
}

interface Baseline {
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  /** The run of the tool these totals are of (SHELLYARD_RUN), when its reports say. */
  run?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const amount = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_AMOUNT ? v : null);
/** A moment in milliseconds since the epoch: larger than any amount, so not read as one. */
const time = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const text = (v: unknown): string | null => (typeof v === 'string' && v ? v.slice(0, MAX_NAME) : null);

/** A reading as this file saved it: already in milliseconds, so no unit guessing. */
function storedReading(v: unknown): LimitReading | null {
  if (!isRecord(v)) return null;
  const pct = amount(v.usedPercentage);
  const resets = typeof v.resetsAt === 'number' && Number.isFinite(v.resetsAt) && v.resetsAt >= 0 ? v.resetsAt : null;
  return pct === null || resets === null ? null : { usedPercentage: Math.min(100, pct), resetsAt: resets };
}

function readFiles(v: unknown): Dict<FileState> {
  const out = dict<FileState>();
  if (!isRecord(v)) return out;
  for (const [file, s] of Object.entries(v)) {
    if (!isRecord(s)) continue;
    const offset = amount(s.offset);
    if (offset === null) continue;
    const models = dict<ModelTotals>();
    if (isRecord(s.models)) {
      for (const [id, m] of Object.entries(s.models)) {
        if (!isRecord(m)) continue;
        models[id] = { costUsd: amount(m.costUsd) ?? 0, tokensIn: amount(m.tokensIn) ?? 0, tokensOut: amount(m.tokensOut) ?? 0 };
      }
    }
    const modelId = text(s.modelId);
    out[file] = { offset, lastAt: typeof s.lastAt === 'number' && Number.isFinite(s.lastAt) ? s.lastAt : 0, models, ...(modelId ? { modelId } : {}) };
  }
  return out;
}

function readNames(v: unknown): Dict<string> {
  const out = dict<string>();
  if (!isRecord(v)) return out;
  for (const [id, name] of Object.entries(v)) if (typeof name === 'string' && name) out[id] = name.slice(0, MAX_NAME);
  return out;
}

function dayKeyOf(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The local calendar day `back` days before the one containing `ms`. Stepping by calendar
 * day, not by 24 hours: days are 23 or 25 hours long when the clocks change.
 */
function dayKey(ms: number, back = 0): string {
  const d = new Date(ms);
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - back);
  return dayKeyOf(d);
}

function readAmounts(v: unknown): Dict<Amounts> {
  const out = dict<Amounts>();
  if (!isRecord(v)) return out;
  for (const [key, a] of Object.entries(v)) {
    if (!isRecord(a)) continue;
    out[key] = { label: text(a.label) ?? key, tokensIn: amount(a.tokensIn) ?? 0, tokensOut: amount(a.tokensOut) ?? 0, costUsd: amount(a.costUsd) ?? 0 };
  }
  return out;
}

function readBucket(v: unknown): Bucket {
  if (!isRecord(v)) return { models: dict<Amounts>(), stories: dict<Amounts>() };
  const bucket: Bucket = { models: readAmounts(v.models), stories: readAmounts(v.stories) };
  if (isRecord(v.wsl)) bucket.wsl = { models: readAmounts(v.wsl.models), stories: readAmounts(v.wsl.stories) };
  return bucket;
}

function readLimits(v: unknown): Limits {
  const readings = dict<LimitReading>();
  if (isRecord(v) && isRecord(v.readings)) {
    for (const [key, r] of Object.entries(v.readings)) {
      const reading = storedReading(r);
      if (reading && key.length <= MAX_NAME) readings[key] = reading;
    }
  }
  return { label: isRecord(v) ? (text(v.label) ?? '') : '', readings, readAt: isRecord(v) ? time(v.readAt) : null };
}

/** Conversation ids are the tool's own, so two tools could in principle use the same one. */
const liveKey = (provider: string, conversationId: string): string => `${provider}:${conversationId}`;

function sameReading(a: LimitReading | null, b: LimitReading | null): boolean {
  return a === b || (a !== null && b !== null && a.usedPercentage === b.usedPercentage && a.resetsAt === b.resetsAt);
}

/** Adds amounts into running sums. Days are visited newest first, so the first label seen is the current name. */
function merge(into: Dict<Amounts>, from: Dict<Amounts>, withCost = true): void {
  for (const [key, a] of Object.entries(from)) {
    const t = (into[key] ??= { label: a.label, tokensIn: 0, tokensOut: 0, costUsd: 0 });
    t.tokensIn += a.tokensIn;
    t.tokensOut += a.tokensOut;
    if (withCost) t.costUsd += a.costUsd;
  }
}

/** The lines of a table, most costly first (most tokens first when there is no cost). */
function lines(bucket: Dict<Amounts>, cost: boolean): UsageLine[] {
  return Object.entries(bucket)
    .map(([key, a]) => ({ key, label: a.label, tokensIn: a.tokensIn, tokensOut: a.tokensOut, costUsd: cost ? a.costUsd : null }))
    .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0) || b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut) || a.label.localeCompare(b.label));
}

function totals(ls: UsageLine[], cost: boolean): { costUsd: number | null; tokensIn: number; tokensOut: number } {
  return {
    costUsd: cost ? ls.reduce((sum, l) => sum + (l.costUsd ?? 0), 0) : null,
    tokensIn: ls.reduce((sum, l) => sum + l.tokensIn, 0),
    tokensOut: ls.reduce((sum, l) => sum + l.tokensOut, 0),
  };
}

type PeriodKey = 'today' | 'week' | 'month';
const PERIOD_DAYS: Record<PeriodKey, number> = { today: 1, week: 7, month: 30 };

export class UsageStore {
  private days = dict<Day>();
  /** How far each file of a provider has been read. Saved with the amounts, so neither gets ahead. */
  private files = dict<FileState>();
  /** Display names of models, learnt from the providers' reports. */
  private names = dict<string>();
  /**
   * Per conversation, the stretch of its running cost that was counted from live status
   * reports. A tool may write a conversation's totals to its files only now and then (Claude
   * Code does so mostly when the session ends), so sessions running here are counted from
   * their status reports as they go. Both sources speak of the same running total, so when
   * the files later cover a stretch already counted live, that stretch is left out.
   */
  private live = dict<{ from: number; to: number; at: number }>();
  /** Limit readings, by provider, then by account (NO_ACCOUNT for a provider without accounts). */
  private limits = dict<Dict<Limits>>();
  /** The provider and account each session last reported with. Sessions do not outlive the server, so neither does this. */
  private readonly sessionAccounts = new Map<string, { provider: string; key: string }>();
  /** Last running totals seen per session. Sessions do not outlive the server, so neither do these. */
  private readonly baselines = new Map<string, Baseline>();
  /**
   * Per session, the runs of the tool whose SessionStart said they began a new conversation
   * (source "startup"): a later run in the same shell that did counts from zero, not from its
   * first report. Sessions do not outlive the server, so neither does this.
   */
  private readonly freshRuns = new Map<string, Set<string>>();
  /** What each session's reports added up to (see spent). */
  private readonly spentBySession = new Map<string, number>();
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly changeCbs: Array<() => void> = [];
  private readonly providers: readonly UsageProvider[];

  constructor(private readonly deps: { now: () => number; file: string; providers?: readonly UsageProvider[] }) {
    this.providers = deps.providers ?? USAGE_PROVIDERS;
    this.load();
  }

  private load(): void {
    const { file } = this.deps;
    if (!existsSync(file)) return;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      this.setAside('.bad');
      return;
    }
    if (!isRecord(raw)) {
      this.setAside('.bad');
      return;
    }
    // A file from a later version may hold things this one would drop on the next save.
    if (typeof raw.version === 'number' && raw.version > FILE_VERSION) {
      this.setAside('.newer');
      return;
    }
    // Version 1 counted costs another way; mixing the two would count things twice.
    const v2 = raw.version === 2;
    if (raw.version !== FILE_VERSION && !v2) {
      this.setAside('.old');
      return;
    }
    this.files = readFiles(raw.files);
    this.names = readNames(raw.names);
    if (isRecord(raw.live)) {
      for (const [id, r] of Object.entries(raw.live)) {
        if (!isRecord(r)) continue;
        const from = amount(r.from);
        const to = amount(r.to);
        // A range saved before ranges were dated counts from now: it is guarded its full time.
        const at = time(r.at) ?? this.deps.now();
        // Before the key named the provider, the only conversations were Claude Code's.
        if (from !== null && to !== null && to >= from) this.live[id.includes(':') ? id : liveKey(V2_PROVIDER, id)] = { from, to, at };
      }
    }
    if (isRecord(raw.days)) {
      for (const [key, d] of Object.entries(raw.days)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !isRecord(d)) continue;
        const day = dict<Bucket>();
        if (v2) day[V2_PROVIDER] = readBucket(d);
        else for (const [provider, b] of Object.entries(d)) if (provider.length <= MAX_NAME) day[provider] = readBucket(b);
        this.days[key] = day;
      }
    }
    if (v2) {
      // Limits saved before they were kept per account (a single `limits`) are dropped: whose
      // they were cannot be known, and the next report of each account brings them back.
      if (isRecord(raw.accounts)) {
        const provider = this.providers.find((x) => x.id === V2_PROVIDER);
        const accounts = dict<Limits>();
        for (const [key, a] of Object.entries(raw.accounts)) {
          if (!provider?.accountKey?.test(key) || !isRecord(a) || Object.keys(accounts).length >= MAX_ACCOUNTS) continue;
          const readings = dict<LimitReading>();
          for (const [old, limit] of Object.entries(V2_LIMITS)) {
            const r = storedReading(a[old]);
            if (r) readings[limit] = r;
          }
          // A time, not an amount: past the bound of amounts (see storedReading).
          accounts[key] = { label: text(a.label) ?? key, readings, readAt: time(a.readAt) };
        }
        this.limits[V2_PROVIDER] = accounts;
      }
    } else if (isRecord(raw.limits)) {
      for (const [provider, l] of Object.entries(raw.limits)) {
        if (provider.length > MAX_NAME || !isRecord(l)) continue;
        const accounts = dict<Limits>();
        for (const [key, a] of Object.entries(isRecord(l.accounts) ? l.accounts : {})) {
          if (key.length <= MAX_NAME && Object.keys(accounts).length < MAX_ACCOUNTS) accounts[key] = readLimits(a);
        }
        this.limits[provider] = accounts;
      }
    }
    if (this.pruneLimits()) this.dirty = true;
    // Written again in the current version at the next save.
    if (v2) this.dirty = true;
  }

  /**
   * Forgets limit readings whose window ended more than SEEN_DAYS ago, and the accounts that
   * no session uses, with no reading in force or ended in the last ACCOUNT_KEEP_MS; at most
   * MAX_ACCOUNTS are kept per provider, those read last. Whether anything was removed.
   */
  private pruneLimits(): boolean {
    const now = this.deps.now();
    const oldest = now - SEEN_DAYS * DAY_MS;
    const latest = (l: Limits): number => Math.max(0, ...Object.values(l.readings).map((r) => r.resetsAt));
    const inUse = new Set([...this.sessionAccounts.values()].map((x) => `${x.provider}\0${x.key}`));
    let removed = false;
    for (const [provider, accounts] of Object.entries(this.limits)) {
      for (const [key, l] of Object.entries(accounts)) {
        for (const [limit, r] of Object.entries(l.readings)) {
          if (r.resetsAt < oldest) {
            delete l.readings[limit];
            removed = true;
          }
        }
        if (Object.keys(l.readings).length === 0 || (key !== NO_ACCOUNT && !inUse.has(`${provider}\0${key}`) && latest(l) < now - ACCOUNT_KEEP_MS)) {
          delete accounts[key];
          removed = true;
        }
      }
      const keys = Object.keys(accounts).sort((x, y) => (accounts[y]!.readAt ?? 0) - (accounts[x]!.readAt ?? 0));
      for (const key of keys.slice(MAX_ACCOUNTS)) {
        delete accounts[key];
        removed = true;
      }
      if (Object.keys(accounts).length === 0) delete this.limits[provider];
    }
    return removed;
  }

  private setAside(suffix: string): void {
    try {
      rmSync(this.deps.file + suffix, { force: true });
      renameSync(this.deps.file, this.deps.file + suffix);
    } catch {
      // Counting from now matters more than keeping the old file.
    }
  }

  /**
   * Whether an incoming limit reading should replace the stored one. A session that has been
   * idle re-sends what it last knew, which may belong to a window that has since ended, or
   * to an earlier window than the one another session already reported.
   */
  private accept(incoming: LimitReading | null, stored: LimitReading | null, now: number): boolean {
    if (!incoming || incoming.resetsAt <= now) return false;
    if (!stored || stored.resetsAt <= now) return true;
    return incoming.resetsAt >= stored.resetsAt;
  }

  /** The amounts of a provider on a day, created empty if need be. */
  private bucket(key: string, provider: string): Bucket {
    const day = (this.days[key] ??= dict<Bucket>());
    return (day[provider] ??= { models: dict<Amounts>(), stories: dict<Amounts>() });
  }

  /** The place of a provider's amounts that sessions inside WSL account for, created empty if need be. */
  private wslBucket(bucket: Bucket): { models: Dict<Amounts>; stories: Dict<Amounts> } {
    return (bucket.wsl ??= { models: dict<Amounts>(), stories: dict<Amounts>() });
  }

  /** Takes one status report of a session, with the story the session is in right now. */
  record(
    sessionId: string,
    p: StatusReport,
    ctx: ReportContext,
  ): void {
    const known = this.providers.find((x) => x.id === p.provider);
    // A report of a provider this version does not know is dropped: nothing of it is stored.
    if (!known) return;
    const now = this.deps.now();
    const provider = known.id;
    let changed = false;

    // On resume a tool may restore the running totals of the conversation's earlier runs.
    // Those were counted (or predate ShellYard): the first report only sets where to count from.
    // A later run of the tool started in the same shell (a shell kept open after the first one
    // ended) is a run of its own: its totals are not the previous run's, and when it continues
    // another conversation they hold that conversation's earlier runs. Its first report, like a
    // resumed session's, only sets where to count from.
    const prior = this.baselines.get(sessionId);
    const run = ctx.run || undefined;
    const newRun = prior !== undefined && run !== undefined && prior.run !== undefined && prior.run !== run;
    // A new run said to have begun a new conversation has nothing of earlier runs in its totals:
    // all it reports is its own, what it spent before its first report included.
    const freshRun = newRun && this.freshRuns.get(sessionId)?.has(run!) === true;
    // Used at most once, by the run's first report: a late report of an earlier run that slipped
    // in between would otherwise make this run's next report count its whole total from zero a
    // second time. A run that has reported is never marked fresh afterwards (see noteRunStart).
    if (run !== undefined && this.freshRuns.get(sessionId)?.has(run)) this.noteRunStart(sessionId, run, false);
    const zero = { costUsd: 0, tokensIn: 0, tokensOut: 0 };
    const base = freshRun
      ? zero
      : (prior === undefined && ctx.resumed) || newRun
        ? { costUsd: p.costUsd ?? 0, tokensIn: p.tokensIn ?? 0, tokensOut: p.tokensOut ?? 0 }
        : (prior ?? zero);
    // A running total lower than the last one seen means the count restarted (a compacted or
    // resumed session), and an enormous jump means the counter is broken: either way take it
    // as the new baseline and add nothing. Never a negative amount, never an absurd one.
    const step = (current: number | null, previous: number, max: number): { delta: number; next: number } => {
      if (current === null) return { delta: 0, next: previous };
      const delta = current - previous;
      return { delta: delta > 0 && delta <= max ? delta : 0, next: current };
    };
    const cost = step(p.costUsd, base.costUsd, MAX_COST_STEP);
    const tin = step(p.tokensIn, base.tokensIn, MAX_TOKEN_STEP);
    const tout = step(p.tokensOut, base.tokensOut, MAX_TOKEN_STEP);
    this.baselines.set(sessionId, { costUsd: cost.next, tokensIn: tin.next, tokensOut: tout.next, run: run ?? prior?.run });
    if (cost.delta > 0) this.spentBySession.set(sessionId, (this.spentBySession.get(sessionId) ?? 0) + cost.delta);

    if (cost.delta > 0 || tin.delta > 0 || tout.delta > 0) {
      const day = this.bucket(dayKey(now), provider);
      const add = (bucket: Dict<Amounts>, k: string, label: string): void => {
        const a = (bucket[k] ??= { label, tokensIn: 0, tokensOut: 0, costUsd: 0 });
        a.label = label;
        a.tokensIn += tin.delta;
        a.tokensOut += tout.delta;
        a.costUsd += cost.delta;
      };
      add(day.models, p.modelId ?? 'unknown', p.modelName ?? p.modelId ?? 'Unknown model');
      const storyId = ctx.storyId ? ctx.storyId.slice(0, MAX_NAME) : '';
      const storyLabel = storyId ? (ctx.storyName ?? storyId).slice(0, MAX_NAME) : NO_STORY_LABEL;
      add(day.stories, storyId, storyLabel);
      if (ctx.wsl) {
        // Counted a second time apart, so that the view can tell WSL from the machine itself.
        const inWsl = this.wslBucket(day);
        add(inWsl.models, p.modelId ?? 'unknown', p.modelName ?? p.modelId ?? 'Unknown model');
        add(inWsl.stories, storyId, storyLabel);
      }
      if (ctx.conversationId && cost.delta > 0) {
        // The stretch of the running total just counted: from where this report started.
        const key = liveKey(provider, ctx.conversationId);
        const range = this.live[key];
        if (range) {
          range.from = Math.min(range.from, base.costUsd);
          range.to = Math.max(range.to, cost.next);
          range.at = now;
        } else {
          this.live[key] = { from: base.costUsd, to: cost.next, at: now };
        }
      }
      changed = true;
    }

    if (this.recordLimits(sessionId, known, p, ctx.account ?? null, now)) changed = true;

    if (changed) {
      this.dirty = true;
      this.scheduleSave();
      for (const cb of this.changeCbs) cb();
    }
  }

  /**
   * Takes the limit readings of a report into the account's they belong to; returns whether
   * anything changed. A provider whose limits belong to accounts keeps them only for a session
   * that says which account it is logged in to: put anywhere else, they could be another's.
   */
  private recordLimits(sessionId: string, provider: UsageProvider, p: StatusReport, account: { key: string; label: string } | null, now: number): boolean {
    let who: { key: string; label: string };
    if (provider.accountKey) {
      if (!account || !provider.accountKey.test(account.key)) return false;
      who = { key: account.key, label: account.label.slice(0, MAX_NAME) };
    } else {
      who = { key: NO_ACCOUNT, label: provider.label };
    }
    let changed = false;
    if (provider.accountKey) {
      const was = this.sessionAccounts.get(sessionId);
      if (was?.provider !== provider.id || was.key !== who.key) {
        this.sessionAccounts.set(sessionId, { provider: provider.id, key: who.key });
        changed = true;
      }
    }
    const declared = new Set(provider.limits.map((l) => l.key));
    const accounts = (this.limits[provider.id] ??= dict<Limits>());
    const known = accounts[who.key];
    const held: Limits = known ?? { label: who.label, readings: dict<LimitReading>(), readAt: null };
    let accepted = false;
    let moved = false;
    const readings = { ...held.readings };
    for (const [key, incoming] of Object.entries(p.limits)) {
      if (!declared.has(key)) continue;
      const stored = held.readings[key] ?? null;
      if (!incoming || !this.accept(incoming, stored, now)) continue;
      accepted = true;
      if (!sameReading(incoming, stored)) moved = true;
      readings[key] = incoming;
    }
    if (accepted) {
      if (!known || moved || held.label !== who.label) changed = true;
      accounts[who.key] = { label: who.label, readings: Object.assign(dict<LimitReading>(), readings), readAt: now };
      if (this.pruneLimits()) changed = true;
    } else if (!known && Object.keys(accounts).length === 0) {
      delete this.limits[provider.id];
    }
    return changed;
  }

  /** How far a file has been read; null if never. */
  fileState(file: string): FileState | null {
    return this.files[file] ?? null;
  }

  /**
   * Takes what a read of a provider's file found: the amounts, and the point reached. Both
   * are recorded together, so that a restart neither loses an amount nor counts it twice.
   */
  applyScan(
    provider: string,
    file: string,
    state: FileState,
    amounts: ScannedAmount[],
    story: { storyId: string | null; storyName: string | null },
    conversationId: string | null = null,
    spans: CostSpan[] = [],
    limits: LimitScan | null = null,
  ): void {
    if (!this.providers.some((x) => x.id === provider)) return;
    this.files[file] = state;
    this.dirty = true;
    const limitsChanged = limits !== null && this.takeLimits(provider.slice(0, MAX_NAME), limits);
    // The part of each step that the live reports of this conversation already counted is
    // left out: the step moved the running total from span.before to span.after, and the
    // reports covered range.from to range.to.
    const liveId = conversationId ? liveKey(provider, conversationId) : null;
    const range = liveId ? this.live[liveId] : undefined;
    if (range) {
      amounts = amounts
        .map((a, i) => {
          const span = spans[i];
          if (!span || span.after <= span.before) return a;
          const overlap = Math.max(0, Math.min(span.after, range.to) - Math.max(span.before, range.from));
          const keep = Math.max(0, 1 - overlap / (span.after - span.before));
          return { ...a, costUsd: a.costUsd * keep, tokensIn: Math.round(a.tokensIn * keep), tokensOut: Math.round(a.tokensOut * keep) };
        })
        .filter((a) => a.costUsd > 1e-9 || a.tokensIn > 0 || a.tokensOut > 0);
      // Once the file has passed the stretch counted live, there is nothing left to guard.
      if (spans.some((s) => s.after >= range.to)) delete this.live[liveId!];
    }
    const storyId = story.storyId ? story.storyId.slice(0, MAX_NAME) : '';
    const storyLabel = storyId ? (story.storyName ?? storyId).slice(0, MAX_NAME) : NO_STORY_LABEL;
    for (const a of amounts) {
      const day = this.bucket(dayKey(a.at), provider);
      for (const [bucket, key, label] of [
        [day.models, a.modelId, a.modelId],
        [day.stories, storyId, storyLabel],
      ] as const) {
        const t = (bucket[key] ??= { label, tokensIn: 0, tokensOut: 0, costUsd: 0 });
        t.label = label;
        t.tokensIn += a.tokensIn;
        t.tokensOut += a.tokensOut;
        t.costUsd += a.costUsd;
      }
    }
    this.scheduleSave();
    if (amounts.length > 0 || limitsChanged) for (const cb of this.changeCbs) cb();
  }

  /**
   * Limits a provider wrote down in its files. Read like those of a status report: a reading
   * of a window that has ended, or of an earlier window than the one stored, is not taken.
   */
  private takeLimits(provider: string, scan: LimitScan): boolean {
    const known = this.providers.find((x) => x.id === provider);
    // A file does not say whose limits they are: only a provider with a single account takes them.
    if (!known || known.accountKey) return false;
    const now = this.deps.now();
    const accounts = (this.limits[provider] ??= dict<Limits>());
    const held = accounts[NO_ACCOUNT];
    const declared = new Set(known.limits.map((l) => l.key));
    let changed = false;
    for (const [key, incoming] of Object.entries(scan.readings)) {
      if (key.length > MAX_NAME || !declared.has(key)) continue;
      const reading = storedReading(incoming);
      const stored = accounts[NO_ACCOUNT]?.readings[key] ?? null;
      if (!reading || !this.accept(reading, stored, now) || sameReading(reading, stored)) continue;
      const limits = (accounts[NO_ACCOUNT] ??= { label: known.label, readings: dict<LimitReading>(), readAt: null });
      limits.readings[key] = reading;
      limits.readAt = Math.max(limits.readAt ?? 0, Math.min(scan.at, now));
      changed = true;
    }
    if (!held && !changed) delete this.limits[provider];
    return changed;
  }

  /** Remembers what a provider calls a model, to show that in place of its id. */
  learnModelName(id: string | null, name: string | null): void {
    if (!id || !name || this.names[id] === name) return;
    this.names[id] = name;
    this.dirty = true;
    this.scheduleSave();
    for (const cb of this.changeCbs) cb();
  }

  /**
   * How a run of a tool in a session began, from its SessionStart hook: `fresh` when it
   * started a new conversation (source "startup"), not when it continued one. Only a few runs are
   * kept per session: a run is asked about at its first report, just after it starts.
   */
  noteRunStart(sessionId: string, run: string, fresh: boolean): void {
    // Its hook came after its first report (two processes, two requests): that report set where
    // to count from already, and the mark would only make a later report count from zero again.
    if (fresh && this.baselines.get(sessionId)?.run === run) return;
    const runs = this.freshRuns.get(sessionId) ?? new Set<string>();
    if (fresh) runs.add(run);
    else runs.delete(run);
    while (runs.size > 8) runs.delete(runs.values().next().value!);
    if (runs.size > 0) this.freshRuns.set(sessionId, runs);
    else this.freshRuns.delete(sessionId);
  }

  /**
   * Forgets the running totals of a session that is gone. `keepSpent`: the session goes on in
   * a new process (restarted in another worktree), and what it spent so far is still its own.
   */
  forgetSession(sessionId: string, opts: { keepSpent?: boolean } = {}): void {
    this.baselines.delete(sessionId);
    this.freshRuns.delete(sessionId);
    if (!opts.keepSpent) this.spentBySession.delete(sessionId);
    if (this.sessionAccounts.delete(sessionId)) for (const cb of this.changeCbs) cb();
  }

  /**
   * What a session has spent since it started here: the sum of what its reports added. A
   * session continuing a conversation starts from that conversation's earlier totals, which
   * are not its own; this is. Null before its first report.
   */
  spent(sessionId: string): number | null {
    return this.baselines.has(sessionId) || this.spentBySession.has(sessionId) ? (this.spentBySession.get(sessionId) ?? 0) : null;
  }

  /** The amounts of a provider over today plus the previous `days - 1` calendar days. */
  private amounts(provider: string, days: number): Bucket {
    const now = this.deps.now();
    const out: Bucket = { models: dict<Amounts>(), stories: dict<Amounts>() };
    for (let i = 0; i < days; i++) {
      const bucket = this.days[dayKey(now, i)]?.[provider];
      if (!bucket) continue;
      merge(out.models, bucket.models);
      merge(out.stories, bucket.stories);
      if (bucket.wsl) {
        const inWsl = this.wslBucket(out);
        merge(inWsl.models, bucket.wsl.models);
        merge(inWsl.stories, bucket.wsl.stories);
      }
    }
    return out;
  }

  private period(provider: UsageProvider, days: number): UsagePeriod {
    const { models, stories, wsl } = this.amounts(provider.id, days);
    const cost = provider.reportsCost;
    const named = (bucket: Dict<Amounts>): UsageLine[] => lines(bucket, cost).map((l) => ({ ...l, label: this.names[l.key] ?? l.label }));
    const byModel = named(models);
    const inWsl = wsl ? named(wsl.models) : [];
    return {
      ...totals(byModel, cost),
      byModel,
      byStory: lines(stories, cost),
      ...(wsl && inWsl.length > 0 && { wsl: { costUsd: totals(inWsl, cost).costUsd, byModel: inWsl, byStory: lines(wsl.stories, cost) } }),
    };
  }

  /** The figures of the providers seen, totalled: tokens of all, cost of those that report one. */
  private combined(seen: readonly ProviderUsage[], key: PeriodKey): CombinedPeriod {
    const stories = dict<Amounts>();
    // The areas to which a provider that reports a cost contributed: the others have none to show.
    const withCost = new Set<string>();
    const now = this.deps.now();
    // Day by day, newest first, so that the first label seen of an area is its current name,
    // whichever provider it came from.
    for (let i = 0; i < PERIOD_DAYS[key]; i++) {
      for (const p of seen) {
        const bucket = this.days[dayKey(now, i)]?.[p.id];
        if (!bucket) continue;
        merge(stories, bucket.stories, p.reportsCost);
        if (p.reportsCost) for (const k of Object.keys(bucket.stories)) withCost.add(k);
      }
    }
    const anyCost = seen.some((p) => p.reportsCost);
    const byStory = lines(stories, anyCost).map((l) => (withCost.has(l.key) ? l : { ...l, costUsd: null }));
    const byProvider: UsageLine[] = seen.map((p) => ({ key: p.id, label: p.label, tokensIn: p[key].tokensIn, tokensOut: p[key].tokensOut, costUsd: p[key].costUsd }));
    return { ...totals(byProvider, anyCost), byProvider, byStory };
  }

  /** Whether a provider has anything to show: amounts in the last 30 days, or a limit reading. */
  private seen(provider: string): boolean {
    const now = this.deps.now();
    const oldest = now - SEEN_DAYS * DAY_MS;
    for (const l of Object.values(this.limits[provider] ?? {})) if (Object.values(l.readings).some((r) => r.resetsAt >= oldest)) return true;
    for (let i = 0; i < SEEN_DAYS; i++) if (this.days[dayKey(now, i)]?.[provider]) return true;
    return false;
  }

  /** The limits a provider declares, with the readings of one account; optional ones only while read. */
  private limitsOf(p: UsageProvider, l: Limits | undefined): UsageLimit[] {
    return p.limits.map((d) => ({ ...d, reading: l?.readings[d.key] ?? null })).filter((d) => !d.optional || d.reading !== null);
  }

  summary(): UsageSummary {
    const providers: ProviderUsage[] = this.providers.map((p) => {
      const held = this.limits[p.id] ?? {};
      // Most recently read first.
      const byRead = Object.entries(held).sort((a, b) => (b[1].readAt ?? 0) - (a[1].readAt ?? 0));
      const accounts: AccountLimits[] = p.accountKey ? byRead.map(([key, l]) => ({ key, label: l.label || key, limits: this.limitsOf(p, l), readAt: l.readAt })) : [];
      const latest = byRead[0]?.[1];
      const sessionAccounts: Record<string, string> = {};
      for (const [id, x] of this.sessionAccounts) if (x.provider === p.id) sessionAccounts[id] = x.key;
      return {
        id: p.id,
        label: p.label,
        reportsCost: p.reportsCost,
        about: p.about,
        seen: this.seen(p.id),
        limits: this.limitsOf(p, latest),
        limitsReadAt: latest?.readAt ?? null,
        accounts,
        sessionAccounts,
        today: this.period(p, PERIOD_DAYS.today),
        week: this.period(p, PERIOD_DAYS.week),
        month: this.period(p, PERIOD_DAYS.month),
      };
    });
    const seen = providers.filter((p) => p.seen);
    return {
      providers,
      all: {
        scope: seen.map((p) => p.label),
        costScope: seen.filter((p) => p.reportsCost).map((p) => p.label),
        today: this.combined(seen, 'today'),
        week: this.combined(seen, 'week'),
        month: this.combined(seen, 'month'),
      },
    };
  }

  /** The local day the store considers "today"; it changing means the summary changed too. */
  today(): string {
    return dayKey(this.deps.now());
  }

  onChange(cb: () => void): void {
    this.changeCbs.push(cb);
  }

  private scheduleSave(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, SAVE_DELAY_MS);
    this.timer.unref?.();
  }

  /** Writes the file now, if anything changed since the last write. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pruneLimits()) this.dirty = true;
    if (!this.dirty) return;
    const oldest = dayKey(this.deps.now(), KEEP_DAYS);
    for (const key of Object.keys(this.days)) if (key < oldest) delete this.days[key];
    // A stretch counted live of a conversation whose transcript is never read here (Claude Code in
    // WSL keeps it in Linux) would otherwise stay for good; past this age none is read anyway.
    const liveCutoff = this.deps.now() - LIVE_KEEP_MS;
    for (const [id, r] of Object.entries(this.live)) if (r.at < liveCutoff) delete this.live[id];
    try {
      const tmp = `${this.deps.file}.tmp`;
      // Files no longer on disk need no reading position kept.
      for (const file of Object.keys(this.files)) if (!existsSync(file)) delete this.files[file];
      writeFileSync(tmp, JSON.stringify({ version: FILE_VERSION, days: this.days, limits: Object.fromEntries(Object.entries(this.limits).map(([provider, accounts]) => [provider, { accounts }])), files: this.files, names: this.names, live: this.live }, null, 1));
      renameSync(tmp, this.deps.file);
      this.dirty = false;
    } catch {
      // Usage history is a convenience; failing to save it must not disturb the sessions.
      // It stays marked as unsaved and is tried again at the next change.
    }
  }
}
