import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../../src/server/config.js';
import { SessionManager } from '../../src/server/session-manager.js';
import type { Profile } from '../../src/shared/types.js';
import { FakeClock, fakePtyFactory, useTempHome } from '../helpers.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('SessionManager session titles', () => {
  const home = useTempHome();
  let mgr: SessionManager;
  let ptys: ReturnType<typeof fakePtyFactory>;
  let work: string;
  const node = process.execPath;
  let path: string | undefined;

  afterEach(() => {
    process.env.PATH = path;
  });

  beforeEach(() => {
    path = process.env.PATH;
    ptys = fakePtyFactory();
    work = join(home.dir(), 'work');
    mkdirSync(work);
    mgr = new SessionManager({
      ptyFactory: ptys.factory,
      now: new FakeClock().now,
      config: () => defaultConfig(),
      port: 7717,
      hookToken: 't',
      hookScriptPath: '/h.js',
      statusScriptPath: '/s.js',
      builtins: () => [],
      gitOf: async () => null,
      headOf: () => null,
    });
  });

  const claude = (extra = {}) => mgr.create({ kind: 'claude', command: node, cwd: work, name: 'Payroll', ...extra });
  const prompt = (id: string, p: string, conversation = A, current?: string) =>
    mgr.sessionTitle(id, { hook_event_name: 'UserPromptSubmit', session_id: conversation, prompt: p, ...(current === undefined ? {} : { session_title: current }) });

  it('titles the first prompt of a session whose name the user chose', () => {
    const s = claude();
    expect(prompt(s.id, 'fix the export')).toBe('Payroll · fix the export');
    expect(prompt(s.id, 'and more', A, 'Payroll · fix the export')).toBeNull();
  });

  it('follows a rename of the terminal at the next prompt', () => {
    const s = claude();
    prompt(s.id, 'fix the export');
    mgr.update(s.id, { name: 'Wages' });
    expect(prompt(s.id, 'next', A, 'Payroll · fix the export')).toBe('Wages · fix the export');
  });

  it('says nothing for a session whose name the user did not choose, and starts once a rename makes it chosen (no transcript yet: the prompt typed)', () => {
    const s = mgr.create({ kind: 'claude', command: node, cwd: work });
    expect(prompt(s.id, 'fix the export')).toBeNull();
    expect(prompt(s.id, 'again')).toBeNull();
    mgr.update(s.id, { name: 'Wages' });
    expect(prompt(s.id, 'third')).toBe('Wages · third');
  });

  it('titles each conversation of the terminal: /clear with the title carried over, or without (no transcript yet: the prompt typed)', () => {
    const s = claude();
    prompt(s.id, 'first');
    expect(prompt(s.id, 'second', B, 'Payroll · first')).toBe('Payroll · second');
    expect(prompt(s.id, 'third', A)).toBe('Payroll · third');
  });

  it('gives no title to a terminal whose name is nothing once cleaned: it counts as unnamed, not as a title made of the prompt alone', () => {
    const s = claude({ name: '\u200b\u200c\u200d\ufeff' });
    expect(prompt(s.id, 'fix the export')).toBeNull();
    mgr.update(s.id, { name: 'Wages' });
    expect(prompt(s.id, 'fix the export')).toBe('Wages · fix the export');
  });

  it('leaves a title of its own alone, and keeps leaving it alone after a rename of the terminal', () => {
    const s = claude();
    expect(prompt(s.id, 'x', A, 'Mine')).toBeNull();
    mgr.update(s.id, { name: 'Wages' });
    expect(prompt(s.id, 'y', A, 'Mine')).toBeNull();
  });

  it('gives no title to a shell, an unknown session, an exited one, or a payload naming no conversation', () => {
    const sh = mgr.create({ kind: 'shell', command: node, cwd: work, name: 'Payroll' });
    expect(prompt(sh.id, 'x')).toBeNull();
    expect(prompt('nope', 'x')).toBeNull();
    const s = claude();
    expect(mgr.sessionTitle(s.id, { hook_event_name: 'UserPromptSubmit', prompt: 'x' })).toBeNull();
    expect(mgr.sessionTitle(s.id, null)).toBeNull();
    ptys.last().exit(0);
    expect(prompt(s.id, 'x')).toBeNull();
  });

  const transcript = (id: string, lines: unknown[]) => {
    const dir = join(home.dir(), 'claude-config', 'projects', 'p');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };
  const user = (content: unknown, extra = {}) => ({ type: 'user', message: { role: 'user', content }, cwd: work, ...extra });

  it('titles a conversation renamed mid-way with its first prompt, from its transcript, not the prompt typed now', () => {
    const s = mgr.create({ kind: 'claude', command: node, cwd: work });
    transcript(A, [
      { type: 'custom-title', customTitle: 'old', sessionId: A },
      user('<local-command-caveat>run directly in Claude Code</local-command-caveat>', { isMeta: true }),
      user('<command-name>/clear</command-name>'),
      user('<local-command-caveat>x</local-command-caveat>', { isMeta: true }),
      user('fix the export'),
      user('ok go on'),
    ]);
    mgr.update(s.id, { name: 'Payroll' });
    expect(prompt(s.id, 'ok go on')).toBe('Payroll · fix the export');
    // The transcript is read once per conversation: later prompts need no file.
    removeTranscripts();
    expect(prompt(s.id, 'next', A, 'Payroll · fix the export')).toBeNull();
  });

  it('titles with the real first prompt when a /clear record comes without its caveat', () => {
    const s = claude();
    transcript(A, [user('<command-name>/clear</command-name>'), user('fix the export')]);
    expect(prompt(s.id, 'ok go on')).toBe('Payroll · fix the export');
    transcript(B, [user('<command-name>/clear</command-name>')]);
    expect(prompt(s.id, 'first words', B)).toBe('Payroll · first words');
  });

  it('falls back to the prompt typed when the transcript holds no prompt yet, or does not exist', () => {
    const s = claude();
    transcript(A, [
      user('<local-command-caveat>run directly in Claude Code</local-command-caveat>', { isMeta: true }),
      user('<command-name>/clear</command-name>'),
    ]);
    expect(prompt(s.id, 'first words')).toBe('Payroll · first words');
    expect(prompt(s.id, 'x', B)).toBe('Payroll · x');
  });

  it('finds the transcript by the conversation id under the projects folder, never by a path of the payload', () => {
    const s = claude();
    transcript(A, [user('from the transcript')]);
    expect(mgr.sessionTitle(s.id, { hook_event_name: 'UserPromptSubmit', session_id: A, prompt: 'typed', transcript_path: join(work, 'evil.jsonl') })).toBe('Payroll · from the transcript');
  });

  it('after /clear and a /rename of the user, keeps the user’s title; a carried title of ours is replaced', () => {
    const s = claude();
    sessionStart(s.id, 'clear', B);
    expect(prompt(s.id, 'add tests', B, 'Bugfix X')).toBeNull();
    sessionStart(s.id, 'clear', A);
    expect(prompt(s.id, 'add tests', A, 'Payroll · old')).toBe('Payroll · add tests');
  });

  it('after a user /rename and a /clear, leaves the renamed title alone', () => {
    const s = claude();
    expect(prompt(s.id, 'fix the bug', A)).toBe('Payroll · fix the bug');
    expect(prompt(s.id, 'more', A, 'my thing')).toBeNull();
    sessionStart(s.id, 'clear', B);
    expect(prompt(s.id, 'new work', B, 'my thing')).toBeNull();
  });

  it('reads the first prompt from the config folder of the session’s launcher (CLAUDE_CONFIG_DIR in its profile)', () => {
    const other = join(home.dir(), 'other-config');
    const dir = join(other, 'projects', 'p');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${A}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: 'from the other config' }, cwd: work }) + '\n');
    const profile: Profile = { id: 'acc', name: 'Other account', kind: 'claude', command: node, args: [], cwd: work, color: '#112233', env: { CLAUDE_CONFIG_DIR: other }, model: null };
    const own = new SessionManager({
      ptyFactory: ptys.factory,
      now: new FakeClock().now,
      config: () => ({ ...defaultConfig(), profiles: [profile] }),
      port: 7717,
      hookToken: 't',
      hookScriptPath: '/h.js',
      statusScriptPath: '/s.js',
      builtins: () => [],
      gitOf: async () => null,
      headOf: () => null,
    });
    const s = own.create({ profileId: 'acc', name: 'Payroll' });
    expect(own.sessionTitle(s.id, { hook_event_name: 'UserPromptSubmit', session_id: A, prompt: 'typed now' })).toBe('Payroll · from the other config');
  });

  it('follows a rename of the terminal made before the next prompt when no state is held (after a restart)', () => {
    const s = claude();
    mgr.update(s.id, { name: 'Wages' });
    expect(prompt(s.id, 'next', A, 'Payroll · fix export')).toBe('Wages · fix export');
    expect(prompt(s.id, 'more', A, 'Wages · fix export')).toBeNull();
  });

  it('follows a rename made after other conversations were titled, for a resumed one titled under the old name', () => {
    const s = claude({ name: 'api' });
    expect(prompt(s.id, 'fix login', A)).toBe('api · fix login');
    mgr.update(s.id, { name: 'web' });
    expect(prompt(s.id, 'more', B, 'api · tests')).toBe('web · tests');
  });

  it('the name before a rename is forgotten once a prompt has been decided', () => {
    const s = claude({ name: 'apl' });
    mgr.update(s.id, { name: 'api' });
    expect(prompt(s.id, 'fix login', A)).toBe('api · fix login');
    expect(prompt(s.id, 'x', B, 'apl · notes')).toBeNull();
  });

  it('a lost answer after a rename, then a resume round trip', () => {
    const s = claude({ name: 'api' });
    expect(prompt(s.id, 'fix login', A)).toBe('api · fix login');
    mgr.update(s.id, { name: 'web' });
    expect(prompt(s.id, 'more', A, 'api · fix login')).toBe('web · fix login');
    expect(prompt(s.id, 'x', B, 'My B')).toBeNull();
    // Known limitation: the terminal remembers one conversation and one previous name. After a rename whose
    // answer is lost, resuming another conversation and coming back leaves the first one under its old title.
    expect(prompt(s.id, 'y', A, 'api · fix login')).toBeNull();
  });

  const sessionStart = (id: string, source: string, conversation: string) =>
    mgr.noteSessionStart(id, { hook_event_name: 'SessionStart', source, session_id: conversation });

  const removeTranscripts = () => rmSync(join(home.dir(), 'claude-config'), { recursive: true, force: true });

  it('titles a /clear made first after a restore, whose conversation carries the old title over', () => {
    const s = claude();
    // The state is empty (the server restarted): without the SessionStart of /clear the carried title would pass for the conversation's own.
    sessionStart(s.id, 'clear', B);
    expect(prompt(s.id, 'add tests', B, 'Payroll · fix export')).toBe('Payroll · add tests');
  });

  it('uses what a /clear told once only, and only for the conversation it named', () => {
    const s = claude();
    sessionStart(s.id, 'clear', B);
    expect(prompt(s.id, 'x', A, 'Mine')).toBeNull();
    expect(prompt(s.id, 'add tests', B, 'Payroll · fix export')).toBe('Payroll · add tests');
    // Used: a later conversation with a title of its own is left alone again.
    expect(prompt(s.id, 'y', A, 'Another')).toBeNull();
  });

  it('ignores a SessionStart that is no /clear, or comes for a terminal whose name is not chosen, a shell, or an unknown session', () => {
    const s = claude();
    sessionStart(s.id, 'resume', B);
    sessionStart(s.id, 'startup', B);
    expect(prompt(s.id, 'x', B, 'Payroll · old')).toBeNull();
    const unnamed = mgr.create({ kind: 'claude', command: node, cwd: work });
    sessionStart(unnamed.id, 'clear', B);
    mgr.update(unnamed.id, { name: 'Wages' });
    expect(prompt(unnamed.id, 'x', B, 'Wages · old')).toBeNull();
    const shell = mgr.create({ kind: 'shell', command: node, cwd: work, name: 'Sh' });
    expect(() => sessionStart(shell.id, 'clear', B)).not.toThrow();
    expect(() => sessionStart('nope', 'clear', B)).not.toThrow();
    expect(mgr.noteSessionStart(s.id, null)).toBeUndefined();
    // Nothing of that was a /clear for s: a carried title of the user's stays theirs, one of ours is not "fresh".
    expect(prompt(s.id, 'y', B, 'Mine · x')).toBeNull();
  });

  it('gives no title, and keeps no state, for Claude Code in WSL', () => {
    const bin = join(home.dir(), 'fake-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, process.platform === 'win32' ? 'wsl.exe' : 'wsl'), '', { mode: 0o755 });
    process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
    const s = mgr.create({ kind: 'claude', command: 'wsl', args: ['-d', 'Ubuntu', '--', 'claude'], cwd: work, name: 'Payroll' });
    expect(s.error).toBeFalsy();
    sessionStart(s.id, 'clear', A);
    expect(prompt(s.id, 'fix the export')).toBeNull();
    expect(prompt(s.id, 'again', A, 'Payroll · fix the export')).toBeNull();
  });

  it('drops what it decided when the session starts in another worktree (restartIn)', () => {
    const s = claude();
    prompt(s.id, 'first');
    const other = join(home.dir(), 'other');
    mkdirSync(other);
    mgr.restartIn(s.id, other);
    // A carried title would be ours had the state been kept; with it dropped it is a foreign one.
    expect(prompt(s.id, 'next', B, 'Payroll · first')).toBeNull();
  });

  it('drops what it decided when the session starts again, and when it becomes a shell', () => {
    const s = claude();
    prompt(s.id, 'first');
    ptys.last().exit(0);
    mgr.restart(s.id);
    // A carried-over title would be ours had the state been kept; with the state dropped it is a foreign one.
    expect(prompt(s.id, 'next', B, 'Payroll · first')).toBeNull();
    ptys.last().exit(0);
    const profile: Profile = { id: 'p', name: 'Shell', kind: 'shell', command: node, args: [], cwd: '', color: '#123456', env: {}, model: null, background: null, font: null };
    mgr.restart(s.id, profile);
    expect(prompt(s.id, 'x', B)).toBeNull();
  });
  describe('a terminal opened by resuming a conversation', () => {
    // A manager that finds the conversation to resume, with the title its list would show.
    const resuming = (title: string, extra: { customTitle?: string; wsl?: string } = { customTitle: title }) =>
      new SessionManager({
        ptyFactory: ptys.factory,
        now: new FakeClock().now,
        config: () => defaultConfig(),
        port: 7717,
        hookToken: 't',
        hookScriptPath: '/h.js',
        statusScriptPath: '/s.js',
        builtins: () => [],
        gitOf: async () => null,
        headOf: () => null,
        findConversation: (id) => (id === A ? { id, cwd: work, title, updatedAt: 0, ...extra } : null),
      });
    const resume = (m: SessionManager, extra = {}) => m.create({ resume: A, command: node, ...extra });
    const promptOf = (m: SessionManager, id: string, p: string, conversation: string, current?: string) =>
      m.sessionTitle(id, { hook_event_name: 'UserPromptSubmit', session_id: conversation, prompt: p, ...(current === undefined ? {} : { session_title: current }) });

    it('takes the first part of a ShellYard title as its name, counts as named, and titles the conversation after /clear', () => {
      const m = resuming('Payroll · fix the export');
      const s = resume(m);
      expect(s.name).toBe('Payroll');
      // The first prompt after the resume: the title is already ours, nothing longer is sent.
      expect(promptOf(m, s.id, 'continue', A, 'Payroll · fix the export')).toBeNull();
      m.noteSessionStart(s.id, { hook_event_name: 'SessionStart', source: 'clear', session_id: B });
      expect(promptOf(m, s.id, 'fix the leave report', B, 'Payroll · fix the export')).toBe('Payroll · fix the leave report');
    });

    it('titles after /clear even when no prompt came before it', () => {
      const m = resuming('Payroll · fix the export');
      const s = resume(m);
      m.noteSessionStart(s.id, { hook_event_name: 'SessionStart', source: 'clear', session_id: B });
      expect(promptOf(m, s.id, 'fix the leave report', B, 'Payroll · fix the export')).toBe('Payroll · fix the leave report');
    });

    it('keeps the rule for a title with no separator: named from the title as before, no title after /clear', () => {
      const m = resuming('Export bug fix');
      const s = resume(m);
      expect(s.name).toBe('Export bug fix');
      m.noteSessionStart(s.id, { hook_event_name: 'SessionStart', source: 'clear', session_id: B });
      expect(promptOf(m, s.id, 'fix the leave report', B, 'Export bug fix')).toBeNull();
    });

    it('takes no name from a title that is not a custom one (an AI title, or the first prompt that looks like ours): unnamed, no title at the first prompt nor after /clear', () => {
      const title = 'Home · Settings · Users page is broken';
      const m = resuming(title, {});
      const s = resume(m);
      expect(s.name).toBe(title.slice(0, 48));
      expect(promptOf(m, s.id, 'continue', A, title)).toBeNull();
      m.noteSessionStart(s.id, { hook_event_name: 'SessionStart', source: 'clear', session_id: B });
      expect(promptOf(m, s.id, 'fix the leave report', B, title)).toBeNull();
    });

    it('with an explicit named false and no name, takes no head: unnamed, no title after /clear', () => {
      // Without the `req.named === undefined` clause the head would be taken: the name would be 'Payroll', which fails here.
      const m = resuming('Payroll · fix the export');
      const s = resume(m, { named: false });
      expect(s.name).toBe('Payroll · fix the export');
      m.noteSessionStart(s.id, { hook_event_name: 'SessionStart', source: 'clear', session_id: B });
      expect(promptOf(m, s.id, 'fix the leave report', B, 'Payroll · fix the export')).toBeNull();
    });

    it('leaves a conversation held in WSL as it is', () => {
      const m = resuming('unused');
      const s = m.create({ resume: A, command: node }, { conversation: { id: A, cwd: '/srv/p', title: 'Payroll · fix the export', customTitle: 'Payroll · fix the export', updatedAt: 0, wsl: 'Ubuntu' } });
      expect(s.name).toBe('Payroll · fix the export');
    });

    it('takes a long name whole: the title in the list is cut at 80 characters, the name is read from the uncut one', () => {
      const name = 'N'.repeat(80);
      const full = `${name} · fix the export`;
      // What the list shows: the title cut at 80 characters, the separator gone.
      const m = new SessionManager({
        ptyFactory: ptys.factory,
        now: new FakeClock().now,
        config: () => defaultConfig(),
        port: 7717,
        hookToken: 't',
        hookScriptPath: '/h.js',
        statusScriptPath: '/s.js',
        builtins: () => [],
        gitOf: async () => null,
        headOf: () => null,
        findConversation: (id) => (id === A ? { id, cwd: work, title: `${full.slice(0, 79)}…`, customTitle: full, updatedAt: 0 } : null),
      });
      const s = resume(m);
      expect(s.name).toBe(name);
      m.noteSessionStart(s.id, { hook_event_name: 'SessionStart', source: 'clear', session_id: B });
      expect(promptOf(m, s.id, 'fix the leave report', B, full)).toBe(`${name} · fix the leave report`);
    });

    it('cuts a terminal name that holds the separator at its first one (known limit)', () => {
      const m = resuming('HCM-1234 · payroll · fix export');
      expect(resume(m).name).toBe('HCM-1234');
    });

    it('stays as the request says: an explicit named false (the restore path) or a name of its own', () => {
      const m = resuming('Payroll · fix the export');
      const restored = resume(m, { name: 'Wages', named: false });
      expect(restored.name).toBe('Wages');
      m.noteSessionStart(restored.id, { hook_event_name: 'SessionStart', source: 'clear', session_id: B });
      expect(promptOf(m, restored.id, 'x', B, 'Payroll · fix the export')).toBeNull();
      const m2 = resuming('Payroll · fix the export');
      expect(resume(m2, { name: 'Wages' }).name).toBe('Wages');
    });
  });
});
