import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { adapterOf, tomlString, type LaunchContext } from '../../src/server/agents.js';
import { defaultConfig } from '../../src/server/config.js';
import { reopenEntry } from '../../src/server/restore.js';
import { SessionManager } from '../../src/server/session-manager.js';
import type { SessionInfo } from '../../src/shared/types.js';
import { FakeClock, fakePtyFactory, useTempHome } from '../helpers.js';

const node = process.execPath;
const THREAD = '0199a213-81c0-7800-8aa1-bbab2a035a53';
const OTHER_THREAD = '0199a213-81c0-7800-8aa1-bbab2a035a54';

/** What Codex hands its notify program at the end of a turn (as documented). */
const turnComplete = (threadId = THREAD, cwd = '/home/me/app'): Record<string, unknown> => ({
  type: 'agent-turn-complete',
  'thread-id': threadId,
  'turn-id': '12345',
  cwd,
  'input-messages': ['Rename `foo` to `bar` and update the callsites.'],
  'last-assistant-message': 'Rename complete and verified `cargo build` succeeds.',
});

const context = (over: Partial<LaunchContext> = {}): LaunchContext => ({
  sessionId: 'sess-1',
  port: 7717,
  hookToken: 'hook-token',
  hookScriptPath: 'C:\\pkg\\dist\\hook\\hook.js',
  statusScriptPath: 'C:\\pkg\\dist\\hook\\statusline.js',
  reportScriptPath: 'C:\\pkg\\dist\\hook\\report.js',
  command: 'codex',
  ownArgs: [],
  env: {},
  resumeIfPresent: false,
  args: [],
  model: null,
  resumeId: null,
  conversationId: null,
  ...over,
});

describe('tomlString', () => {
  it('writes a Windows path as a literal string, backslashes and spaces kept', () => {
    expect(tomlString('C:\\Program Files\\nodejs\\node.exe')).toBe("'C:\\Program Files\\nodejs\\node.exe'");
  });
  it('falls back to a basic string when a literal one cannot hold it', () => {
    expect(tomlString("it's")).toBe('"it\'s"');
    expect(tomlString('a\nb')).toBe('"a\\nb"');
  });
});

describe('the Codex adapter', () => {
  const codex = adapterOf('codex')!;

  it('cannot choose the id of a new conversation', () => expect(codex.namesConversation).toBe(false));

  it('points notify at the report script, then passes the model and the launcher arguments', () => {
    const { args, env } = codex.launch(context({ model: 'gpt-5-codex', args: ['--search'] }));
    expect(args).toEqual(['-c', `notify=[${tomlString(process.execPath)}, 'C:\\pkg\\dist\\hook\\report.js']`, '-m', 'gpt-5-codex', '--search']);
    expect(env).toEqual({ SHELLYARD_SESSION_ID: 'sess-1', SHELLYARD_PORT: '7717', SHELLYARD_HOOK_TOKEN: 'hook-token' });
  });

  it('continues a conversation with codex resume', () => {
    const { args } = codex.launch(context({ resumeId: THREAD }));
    expect(args.slice(0, 3)).toEqual(['resume', THREAD, '-c']);
    expect(args).not.toContain('-m');
  });

  it('reads the end of a turn, the conversation and the folder from a notify payload', () => {
    expect(codex.parseReport!(turnComplete())).toEqual({ turnEnd: true, conversationId: THREAD, cwd: '/home/me/app' });
  });

  it('reads a notification of another type without ending the turn', () => {
    expect(codex.parseReport!({ type: 'approval-requested', 'thread-id': THREAD })).toEqual({ turnEnd: false, conversationId: THREAD, cwd: null });
  });

  it('refuses what is not a notification', () => {
    for (const raw of [null, 'agent-turn-complete', [], {}, { type: 3 }]) expect(codex.parseReport!(raw)).toBeNull();
  });
});

describe('a Codex session', () => {
  const home = useTempHome();
  let clock: FakeClock;
  let ptys: ReturnType<typeof fakePtyFactory>;
  let mgr: SessionManager;
  let work: string;
  let other: string;

  beforeEach(() => {
    clock = new FakeClock();
    ptys = fakePtyFactory();
    work = join(home.dir(), 'work');
    other = join(home.dir(), 'other');
    mkdirSync(work);
    mkdirSync(other);
    mgr = new SessionManager({
      ptyFactory: ptys.factory,
      now: clock.now,
      config: defaultConfig,
      port: 7717,
      hookToken: 'hook-token',
      hookScriptPath: join(home.dir(), 'hook', 'hook.js'),
      statusScriptPath: join(home.dir(), 'hook', 'statusline.js'),
      builtins: () => [],
      gitOf: async () => null,
      headOf: () => null,
    });
  });

  const codex = (extra = {}): SessionInfo => mgr.create({ kind: 'codex', command: node, cwd: work, ...extra });
  const args = (): string[] => {
    const a = ptys.last().launch.args;
    if (typeof a === 'string') throw new Error('expected a list of arguments');
    return a;
  };

  it('starts idle with its model, the report script beside the hook script, and no conversation yet', () => {
    const s = codex({ model: 'o3' });
    expect(s).toMatchObject({ kind: 'codex', status: 'idle', model: 'o3', error: null });
    expect(args()[1]).toContain(join(home.dir(), 'hook', 'report.js'));
    expect(ptys.last().opts.env.SHELLYARD_SESSION_ID).toBe(s.id);
    expect(mgr.conversationOf(s.id)).toBeNull();
  });

  it('learns its conversation and is finished when a turn ends', () => {
    const s = codex();
    mgr.input(s.id, 'fix it\r');
    clock.advance(1_000);
    ptys.last().emit('thinking…');
    expect(mgr.get(s.id)!.status).toBe('working');
    expect(mgr.report(s.id, turnComplete(THREAD, work))).toBe(true);
    expect(mgr.get(s.id)).toMatchObject({ status: 'attention', reason: 'finished', liveCwd: work });
    expect(mgr.conversationOf(s.id)).toBe(THREAD);
    // Codex draws its answer after notifying: that is not a new turn.
    ptys.last().emit('final answer');
    expect(mgr.get(s.id)!.status).toBe('attention');
    mgr.input(s.id, 'n');
    expect(mgr.get(s.id)!.status).toBe('idle');
  });

  it('a banner at launch calls for nobody', () => {
    const s = codex();
    ptys.last().emit('OpenAI Codex banner');
    clock.advance(600_000);
    mgr.tick();
    expect(mgr.get(s.id)!.status).toBe('idle');
  });

  it('accepts a report it does not understand, and changes nothing', () => {
    const s = codex();
    expect(mgr.report(s.id, { nothing: true })).toBe(true);
    expect(mgr.get(s.id)!.status).toBe('idle');
    expect(mgr.conversationOf(s.id)).toBeNull();
  });

  it('takes no report for a session whose kind reads none, or that has ended', () => {
    const shell = mgr.create({ kind: 'shell', command: node, cwd: work });
    const agent = mgr.create({ kind: 'agent', command: node, cwd: work });
    expect(mgr.report(shell.id, turnComplete())).toBe(false);
    expect(mgr.report(agent.id, turnComplete())).toBe(false);
    expect(mgr.report('nope', turnComplete())).toBe(false);
    const s = codex();
    ptys.last().exit(0);
    expect(mgr.report(s.id, turnComplete())).toBe(false);
  });

  it('starts a fresh conversation in another worktree, and ignores the late report of the old one', () => {
    const s = codex();
    mgr.report(s.id, turnComplete());
    mgr.restartIn(s.id, other);
    expect(args()).not.toContain('resume');
    expect(mgr.conversationOf(s.id)).toBeNull();
    mgr.report(s.id, turnComplete(THREAD));
    expect(mgr.conversationOf(s.id)).toBeNull();
    expect(mgr.get(s.id)!.status).toBe('idle');
    mgr.report(s.id, turnComplete(OTHER_THREAD));
    expect(mgr.conversationOf(s.id)).toBe(OTHER_THREAD);
  });

  it('is restored continuing its conversation, in its folder, with no transcript to look up', () => {
    const s = codex({ name: 'codex work', model: 'o3' });
    mgr.report(s.id, turnComplete());
    const [entry] = mgr.restorable();
    expect(entry).toMatchObject({ kind: 'codex', conversationId: THREAD, model: 'o3' });
    mgr.remove(s.id);
    const back = reopenEntry(mgr, entry!, () => null);
    expect(back).toMatchObject({ kind: 'codex', name: 'codex work', cwd: work, model: 'o3', resumed: true, error: null });
    expect(args().slice(0, 2)).toEqual(['resume', THREAD]);
    expect(mgr.conversationOf(back.id)).toBe(THREAD);
  });

  it('is restored fresh when it never finished a turn', () => {
    const s = codex();
    const [entry] = mgr.restorable();
    mgr.remove(s.id);
    const back = reopenEntry(mgr, entry!, () => null);
    expect(back.resumed).toBe(false);
    expect(args()).not.toContain('resume');
  });

  it('refuses to continue a conversation already open, or one whose id is not valid', () => {
    const s = codex();
    mgr.report(s.id, turnComplete());
    expect(codex({ resume: THREAD }).error).toMatch(/already open here/);
    expect(codex({ resume: 'not-an-id; rm -rf' }).error).toMatch(/not valid/);
  });
});
