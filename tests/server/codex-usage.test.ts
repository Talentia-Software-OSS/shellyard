import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_USAGE } from '../../src/server/claude-usage.js';
import { CODEX_USAGE, codexSessions, scanCodexText } from '../../src/server/codex-usage.js';
import { UsageStore, type UsageFileSource } from '../../src/server/usage.js';
import { emptyFileState, UsageScanner } from '../../src/server/usage-scanner.js';
import { useTempHome } from '../helpers.js';

// Lines as the Codex CLI writes them to its rollout files. The format is not documented:
// these are recorded shapes, and the reader must stay on its feet with anything else.
const THREAD = '0199a213-81c0-7800-8aa1-bbab2a035a53';
const OTHER = '0199a213-81c0-7800-8aa1-bbab2a035a54';
const T1 = '2026-11-17T10:00:00.000Z';
const T2 = '2026-11-17T11:00:00.000Z';

const meta = (): string => JSON.stringify({ timestamp: T1, type: 'session_meta', payload: { id: THREAD, cwd: '/home/me/app', cli_version: '0.50.0' } });
const turn = (model: string, at = T1): string =>
  JSON.stringify({ timestamp: at, type: 'turn_context', payload: { cwd: '/home/me/app', approval_policy: 'on-request', model, effort: 'medium' } });
const tokens = (input: number, output: number, at = T1, rateLimits: unknown = undefined): string =>
  JSON.stringify({
    timestamp: at,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: input, cached_input_tokens: Math.floor(input / 2), output_tokens: output, reasoning_output_tokens: 3, total_tokens: input + output },
        last_token_usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 2 },
        model_context_window: 272000,
      },
      ...(rateLimits === undefined ? {} : { rate_limits: rateLimits }),
    },
  });
const message = (text: string): string =>
  JSON.stringify({ timestamp: T1, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
const text = (...lines: string[]): string => lines.join('\n') + '\n';

describe('scanCodexText', () => {
  it('turns running token totals into amounts of the model in use, dated by their line', () => {
    const r = scanCodexText(text(meta(), turn('gpt-5-codex'), tokens(1000, 100), message('done'), tokens(1500, 160, T2)), emptyFileState(), 0);
    expect(r.amounts).toEqual([
      { at: Date.parse(T1), modelId: 'gpt-5-codex', costUsd: 0, tokensIn: 1000, tokensOut: 100 },
      { at: Date.parse(T2), modelId: 'gpt-5-codex', costUsd: 0, tokensIn: 500, tokensOut: 60 },
    ]);
  });

  it('follows a change of model within a conversation', () => {
    const r = scanCodexText(text(turn('gpt-5-codex'), tokens(100, 10), turn('o3', T2), tokens(150, 30, T2)), emptyFileState(), 0);
    expect(r.amounts.map((a) => [a.modelId, a.tokensIn, a.tokensOut])).toEqual([
      ['gpt-5-codex', 100, 10],
      ['o3', 50, 20],
    ]);
  });

  it('continues from where an earlier read stopped, model included, without counting twice', () => {
    const first = scanCodexText(text(turn('gpt-5-codex'), tokens(100, 10)), emptyFileState(), 0);
    const second = scanCodexText(text(tokens(100, 10), tokens(130, 12)), first.state, 0);
    expect(second.amounts).toEqual([{ at: Date.parse(T1), modelId: 'gpt-5-codex', costUsd: 0, tokensIn: 30, tokensOut: 2 }]);
  });

  it('takes a total that went down as a count restarted from zero', () => {
    const first = scanCodexText(text(turn('o3'), tokens(500, 50)), emptyFileState(), 0);
    expect(scanCodexText(text(tokens(40, 4)), first.state, 0).amounts.map((a) => a.tokensIn)).toEqual([40]);
  });

  it('reads the plan limits by the length of their window, the last ones stated winning', () => {
    const at = Date.parse(T2);
    const r = scanCodexText(
      text(
        tokens(10, 1, T1, { primary: { used_percent: 5, window_minutes: 300, resets_in_seconds: 100 } }),
        tokens(20, 2, T2, {
          primary: { used_percent: 12.5, window_minutes: 300, resets_in_seconds: 3600 },
          secondary: { used_percent: 40, window_minutes: 10080, resets_at: 1795000000 },
        }),
      ),
      emptyFileState(),
      0,
    );
    expect(r.limits).toEqual({
      at,
      readings: { five_hour: { usedPercentage: 12.5, resetsAt: at + 3600 * 1000 }, seven_day: { usedPercentage: 40, resetsAt: 1795000000 * 1000 } },
    });
  });

  it('places the windows of an older file, which does not give their length, by their slot', () => {
    const r = scanCodexText(text(tokens(10, 1, T1, { primary: { used_percent: 1, resets_in_seconds: 60 }, secondary: { used_percent: 2, resets_in_seconds: 60 } })), emptyFileState(), 0);
    expect(Object.keys(r.limits!.readings).sort()).toEqual(['five_hour', 'seven_day']);
  });

  it('leaves out a window of a length it does not know', () => {
    const r = scanCodexText(text(tokens(10, 1, T1, { primary: { used_percent: 1, window_minutes: 60, resets_in_seconds: 60 } })), emptyFileState(), 0);
    expect(r.limits).toBeNull();
  });

  it('skips damaged lines, absurd figures, and lines it does not know', () => {
    const r = scanCodexText(
      text(
        '{"timestamp":"x","type":"event_msg","payload":{"type":"token_count", broken',
        JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: -5, output_tokens: 1 } } } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 'many', output_tokens: 1 } } } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: null } }),
        JSON.stringify({ type: 'turn_context', payload: { model: 42 } }),
        JSON.stringify({ type: 'something_new', payload: { type: 'token_count' } }),
        message('"type":"token_count" quoted in an answer'),
        '',
      ),
      emptyFileState(),
      0,
    );
    expect(r.amounts).toEqual([]);
    expect(r.limits).toBeNull();
  });

  it('dates amounts by the fallback time when their line has none', () => {
    const r = scanCodexText(text(JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5, output_tokens: 1 } } } })), emptyFileState(), 1234);
    expect(r.amounts).toEqual([{ at: 1234, modelId: 'unknown', costUsd: 0, tokensIn: 5, tokensOut: 1 }]);
  });
});

describe('Codex usage on this machine', () => {
  const home = useTempHome();
  let now = 0;
  let sessions = '';
  let store: UsageStore;
  let scanner: UsageScanner;
  const stories: Record<string, { storyId: string; storyName: string }> = {};

  function write(day: string, id: string, content: string): string {
    const dir = join(sessions, ...day.split('-'));
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `rollout-${day}T10-00-00-${id}.jsonl`);
    writeFileSync(f, content);
    utimesSync(f, new Date(now), new Date(now));
    return f;
  }
  const drain = async (): Promise<void> => {
    for (let i = 0; i < 100 && (await scanner.tick(1 << 20)); i++);
  };
  const codexOf = () => store.summary().providers.find((p) => p.id === 'codex')!;

  beforeEach(() => {
    now = Date.parse('2026-11-17T12:00:00.000Z');
    sessions = join(home.dir(), 'codex', 'sessions');
    store = new UsageStore({ now: () => now, file: join(home.dir(), 'usage.json'), providers: [CLAUDE_USAGE, CODEX_USAGE] });
    scanner = new UsageScanner({ sources: [codexSessions(() => sessions)], usage: store, now: () => now, storyOf: (id) => stories[id] ?? { storyId: null, storyName: null } });
  });

  it('counts the tokens of every Codex conversation by model, and shows no cost', async () => {
    write('2026-11-17', THREAD, text(meta(), turn('gpt-5-codex'), tokens(1000, 100)));
    write('2026-11-16', OTHER, text(turn('o3', '2026-11-16T10:00:00.000Z'), tokens(200, 20, '2026-11-16T10:00:00.000Z')));
    await drain();
    const codex = codexOf();
    expect(codex.seen).toBe(true);
    expect(codex.today).toMatchObject({ costUsd: null, tokensIn: 1000, tokensOut: 100 });
    expect(codex.week.byModel.map((l) => [l.key, l.tokensIn, l.costUsd])).toEqual([
      ['gpt-5-codex', 1000, null],
      ['o3', 200, null],
    ]);
  });

  it('is totalled with the other tools in tokens, never in cost', async () => {
    write('2026-11-17', THREAD, text(turn('gpt-5-codex'), tokens(1000, 100)));
    await drain();
    store.record('s1', { provider: 'claude', modelId: 'opus', modelName: 'Opus', costUsd: 2, tokensIn: 50, tokensOut: 5, limits: {} }, { storyId: null, storyName: null });
    const { all } = store.summary();
    expect(all.scope).toEqual(['Claude Code', 'Codex CLI']);
    expect(all.costScope).toEqual(['Claude Code']);
    expect(all.today).toMatchObject({ tokensIn: 1050, tokensOut: 105, costUsd: 2 });
  });

  it('keeps its plan limits apart from those of another tool', async () => {
    store.record(
      's1',
      { provider: 'claude', modelId: null, modelName: null, costUsd: null, tokensIn: null, tokensOut: null, limits: { five_hour: { usedPercentage: 80, resetsAt: now + 1000 } } },
      // Claude's limits belong to an account; Codex has a single one, which needs no name.
      { storyId: null, storyName: null, account: { key: 'a:1111111111111111', label: 'Me' } },
    );
    write('2026-11-17', THREAD, text(tokens(10, 1, '2026-11-17T11:59:00.000Z', { primary: { used_percent: 7, window_minutes: 300, resets_in_seconds: 3600 } })));
    await drain();
    const [claude, codex] = store.summary().providers;
    expect(claude!.accounts[0]!.limits.find((l) => l.key === 'five_hour')!.reading!.usedPercentage).toBe(80);
    expect(codex!.limits.find((l) => l.key === 'five_hour')!.reading).toEqual({ usedPercentage: 7, resetsAt: Date.parse('2026-11-17T12:59:00.000Z') });
    expect(codex!.limitsReadAt).toBe(Date.parse('2026-11-17T11:59:00.000Z'));
  });

  it('is a registered provider of the default store, and what it reports, limits included, is kept', async () => {
    const plain = new UsageStore({ now: () => now, file: join(home.dir(), 'plain-usage.json') });
    const own = new UsageScanner({ sources: [codexSessions(() => sessions)], usage: plain, now: () => now, storyOf: () => ({ storyId: null, storyName: null }) });
    write('2026-11-17', THREAD, text(turn('gpt-5-codex'), tokens(1000, 100, '2026-11-17T11:59:00.000Z', {
      primary: { used_percent: 7, window_minutes: 300, resets_in_seconds: 3600 },
      secondary: { used_percent: 30, window_minutes: 10080, resets_in_seconds: 86400 },
    })));
    for (let i = 0; i < 100 && (await own.tick(1 << 20)); i++);
    const codex = plain.summary().providers.find((p) => p.id === 'codex')!;
    expect(codex.seen).toBe(true);
    expect(codex.today).toMatchObject({ tokensIn: 1000, tokensOut: 100 });
    expect(codex.limits.map((l) => [l.key, l.reading?.usedPercentage])).toEqual(expect.arrayContaining([['five_hour', 7], ['seven_day', 30]]));
    // Every limit key the reader can produce is declared by the provider.
    expect(CODEX_USAGE.limits.map((l) => l.key).sort()).toEqual(['five_hour', 'seven_day']);
  });

  it('does not take limits of a window that has already reset', async () => {
    write('2026-11-17', THREAD, text(tokens(10, 1, T1, { primary: { used_percent: 99, window_minutes: 300, resets_in_seconds: 60 } })));
    await drain();
    expect(codexOf().limits.every((l) => l.reading === null)).toBe(true);
  });

  it('files a conversation open in a story under that story', async () => {
    stories[THREAD] = { storyId: 'st1', storyName: 'Checkout' };
    write('2026-11-17', THREAD, text(turn('o3'), tokens(100, 10)));
    await drain();
    expect(codexOf().today.byStory.map((l) => [l.label, l.tokensIn])).toEqual([['Checkout', 100]]);
  });

  it('adds only what is new when a file grows, also after a restart of the server', async () => {
    const f = write('2026-11-17', THREAD, text(turn('o3'), tokens(100, 10)));
    await drain();
    writeFileSync(f, text(turn('o3'), tokens(100, 10), tokens(160, 15)));
    utimesSync(f, new Date(now), new Date(now));
    store.flush();
    store = new UsageStore({ now: () => now, file: join(home.dir(), 'usage.json'), providers: [CLAUDE_USAGE, CODEX_USAGE] });
    scanner = new UsageScanner({ sources: [codexSessions(() => sessions)], usage: store, now: () => now, storyOf: () => ({ storyId: null, storyName: null }) });
    await drain();
    expect(codexOf().today.byModel).toEqual([{ key: 'o3', label: 'o3', tokensIn: 160, tokensOut: 15, costUsd: null }]);
  });

  it('reads only rollout files, and nothing at all when Codex never ran here', async () => {
    mkdirSync(join(sessions, '2026', '11', '17'), { recursive: true });
    writeFileSync(join(sessions, '2026', '11', '17', 'notes.jsonl'), text(tokens(100, 10)));
    await drain();
    expect(codexOf().seen).toBe(false);
    const lonely = new UsageScanner({ sources: [codexSessions(() => join(home.dir(), 'nowhere'))], usage: store, now: () => now, storyOf: () => ({ storyId: null, storyName: null }) });
    expect(await lonely.tick(1 << 20)).toBe(false);
  });
});

describe('the usage scanner', () => {
  const home = useTempHome();

  it('reads every source, and one that fails does not stop the others', async () => {
    const now = Date.parse('2026-11-17T12:00:00.000Z');
    const store = new UsageStore({ now: () => now, file: join(home.dir(), 'usage.json'), providers: [CLAUDE_USAGE, CODEX_USAGE] });
    const f = join(home.dir(), 'a.log');
    writeFileSync(f, 'spent 7\nspent 3\n');
    utimesSync(f, new Date(now), new Date(now));
    const broken: UsageFileSource = {
      provider: 'claude',
      list: () => Promise.reject(new Error('unreadable')),
      scan: () => {
        throw new Error('never called');
      },
    };
    // A made-up tool that writes "spent <tokens>" lines: all a source has to know.
    const plain: UsageFileSource = {
      provider: 'codex',
      list: async () => [{ file: f, id: null, size: 16, mtimeMs: now }],
      scan: (t, prev, at) => ({
        state: prev,
        amounts: t
          .split('\n')
          .filter((l) => l.startsWith('spent '))
          .map((l) => ({ at, modelId: 'm', costUsd: 0, tokensIn: Number(l.slice(6)), tokensOut: 0 })),
      }),
    };
    const scanner = new UsageScanner({ sources: [broken, plain], usage: store, now: () => now, storyOf: () => ({ storyId: null, storyName: null }) });
    await scanner.tick(1 << 20);
    expect(store.summary().providers.find((p) => p.id === 'codex')!.today.tokensIn).toBe(10);
    expect(store.fileState(f)?.offset).toBe(16);
  });

  it('passes over lines a source chokes on, rather than reading them again and again', async () => {
    const now = Date.parse('2026-11-17T12:00:00.000Z');
    const store = new UsageStore({ now: () => now, file: join(home.dir(), 'usage.json') });
    const f = join(home.dir(), 'b.log');
    writeFileSync(f, 'x\n');
    const choking: UsageFileSource = {
      provider: 'claude',
      list: async () => [{ file: f, id: null, size: 2, mtimeMs: now }],
      scan: () => {
        throw new Error('bad format');
      },
    };
    const scanner = new UsageScanner({ sources: [choking], usage: store, now: () => now, storyOf: () => ({ storyId: null, storyName: null }) });
    expect(await scanner.tick(1 << 20)).toBe(false);
    expect(store.fileState(f)?.offset).toBe(2);
  });
});
