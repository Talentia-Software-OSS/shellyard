import { CLAUDE_USAGE } from './claude-usage.js';
import { claudeProjectsDir, listTranscriptFilesAsync } from './conversations.js';
import type { CostSpan, FileState, ModelTotals, ScannedAmount, UsageFileSource, UsageStore } from './usage.js';
import { emptyFileState, UsageScanner } from './usage-scanner.js';

export { emptyFileState };

// What Claude Code costs is read from its own transcripts. After every turn it writes a
// "cost-state" line holding the running totals of the conversation, per model: its own
// estimate of the cost, and the tokens. The difference between two such lines is what the
// turn in between cost, and the message line before it says when. Reading the transcripts
// covers every Claude Code session on the machine, in whatever window it runs, which is
// what "today's cost" has to mean.
//
// The usage scanner (usage-scanner.ts) reads transcripts only where they have grown, a bounded
// amount at a time. The format is not a documented contract: lines that are not understood
// are skipped.

const COST_MARK = '"type":"cost-state"';
const TIME_MARK = '"timestamp":"';
const MAX_TOTAL_COST = 1e6;
const MAX_TOTAL_TOKENS = 1e13;
const MAX_MODEL_ID = 100;

const num = (v: unknown, max: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null);

function totalsOf(v: unknown): ModelTotals | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const costUsd = num(o.costUSD, MAX_TOTAL_COST);
  const input = num(o.inputTokens, MAX_TOTAL_TOKENS);
  const output = num(o.outputTokens, MAX_TOTAL_TOKENS);
  if (costUsd === null || input === null || output === null) return null;
  // Reading from and writing to the prompt cache is input too.
  const cached = (num(o.cacheReadInputTokens, MAX_TOTAL_TOKENS) ?? 0) + (num(o.cacheCreationInputTokens, MAX_TOTAL_TOKENS) ?? 0);
  return { costUsd, tokensIn: input + cached, tokensOut: output };
}

/** The time on a message line, read without parsing the line (which may be very long). */
function timeOf(line: string): number | null {
  const i = line.lastIndexOf(TIME_MARK);
  if (i < 0) return null;
  const t = Date.parse(line.slice(i + TIME_MARK.length, i + TIME_MARK.length + 24));
  return Number.isNaN(t) ? null : t;
}

/**
 * Reads complete transcript lines, continuing from an earlier state. Returns what was spent
 * in them and the state to continue from. `fallbackAt` dates amounts found before any
 * message line.
 */
export function scanText(
  text: string,
  prev: FileState,
  fallbackAt: number,
): { state: FileState; amounts: ScannedAmount[]; spans: CostSpan[] } {
  const models = Object.assign(Object.create(null) as Record<string, ModelTotals>, prev.models);
  let lastAt = prev.lastAt;
  const amounts: ScannedAmount[] = [];
  /** For each amount, how the step it came from moved the conversation's running cost. */
  const spans: CostSpan[] = [];
  const totalCost = (): number => Object.values(models).reduce((sum, m) => sum + m.costUsd, 0);

  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end);
    start = end + 1;

    // The marker must be near the start: a line merely quoting it inside its content is not one.
    const mark = line.indexOf(COST_MARK);
    if (mark >= 0 && mark < 8) {
      let usage: unknown;
      try {
        usage = (JSON.parse(line) as { modelUsage?: unknown }).modelUsage;
      } catch {
        continue;
      }
      if (typeof usage !== 'object' || usage === null) continue;
      const before = totalCost();
      const firstOfStep = amounts.length;
      for (const [id, raw] of Object.entries(usage)) {
        const now = totalsOf(raw);
        if (!now || !id || id.length > MAX_MODEL_ID) continue;
        const was = models[id] ?? { costUsd: 0, tokensIn: 0, tokensOut: 0 };
        // A total lower than the last one is a count that started again from zero.
        const step = (a: number, b: number): number => (a >= b ? a - b : a);
        const delta = { costUsd: step(now.costUsd, was.costUsd), tokensIn: step(now.tokensIn, was.tokensIn), tokensOut: step(now.tokensOut, was.tokensOut) };
        models[id] = now;
        if (delta.costUsd > 0 || delta.tokensIn > 0 || delta.tokensOut > 0) amounts.push({ at: lastAt || fallbackAt, modelId: id, ...delta });
      }
      const after = totalCost();
      for (let i = firstOfStep; i < amounts.length; i++) spans.push({ before, after });
      continue;
    }
    if (line.startsWith('{"type":')) continue; // bookkeeping lines carry no time
    const at = timeOf(line);
    if (at !== null) lastAt = at;
  }
  return { state: { offset: prev.offset, lastAt, models }, amounts, spans };
}

/** Claude Code's transcripts, as a usage source: one file per conversation, named by its id. */
export function claudeTranscripts(dir: () => string = claudeProjectsDir): UsageFileSource {
  return {
    provider: CLAUDE_USAGE.id,
    list: () => listTranscriptFilesAsync(dir()),
    scan: scanText,
  };
}

export interface ScannerDeps {
  dir: () => string;
  usage: UsageStore;
  now: () => number;
  /** The story of the session in which a conversation is open here, if it is. */
  storyOf: (conversationId: string) => { storyId: string | null; storyName: string | null };
}

/** A scanner of Claude Code's transcripts alone. */
export class TranscriptScanner extends UsageScanner {
  constructor(deps: ScannerDeps) {
    super({ sources: [claudeTranscripts(deps.dir)], usage: deps.usage, now: deps.now, storyOf: deps.storyOf });
  }
}
