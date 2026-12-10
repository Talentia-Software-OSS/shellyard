import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../../src/server/config.js';
import { reopenEntry } from '../../src/server/restore.js';
import { defaultWslProgram, SessionManager } from '../../src/server/session-manager.js';
import type { Conversation } from '../../src/shared/types.js';
import { FakeClock, fakePtyFactory, useTempHome } from '../helpers.js';

const ID = '0f0e0d0c-0b0a-4908-8706-050403020100';
const LINUX_CWD = '/home/u/my app';

/**
 * A stand-in for wsl.exe on PATH, so the command resolves on any machine; the fake terminal
 * never runs it. Windows needs an executable extension to resolve a bare name.
 */
function useFakeWsl(dir: () => string): void {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.PATH;
    const bin = join(dir(), 'fake-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, process.platform === 'win32' ? 'wsl.exe' : 'wsl'), '', { mode: 0o755 });
    process.env.PATH = `${bin}${delimiter}${previous ?? ''}`;
  });
  afterEach(() => {
    process.env.PATH = previous;
  });
}

describe('SessionManager: a conversation held in WSL', () => {
  const home = useTempHome();
  useFakeWsl(home.dir);
  let ptys: ReturnType<typeof fakePtyFactory>;
  let mgr: SessionManager;
  let windowsAsked: string[];
  const inWsl: Conversation = { id: ID, title: 'Fix the parser', cwd: LINUX_CWD, updatedAt: 1, wsl: 'Ubuntu-22.04' };

  beforeEach(() => {
    ptys = fakePtyFactory();
    windowsAsked = [];
    const config = defaultConfig();
    mgr = new SessionManager({
      ptyFactory: ptys.factory,
      now: new FakeClock().now,
      config: () => config,
      port: 7717,
      hookToken: 'hook-token',
      hookScriptPath: '/pkg/dist/hook/hook.js',
      statusScriptPath: '/pkg/dist/hook/statusline.js',
      builtins: () => [],
      gitOf: async () => null,
      headOf: () => null,
      findConversation: (id) => {
        windowsAsked.push(id);
        return null;
      },
      findWslConversation: (id) => (id.toLowerCase() === ID ? inWsl : null),
      wslProgram: 'wsl',
    });
  });

  it('continues by default with the wsl.exe of System32 on Windows, never one found on PATH', () => {
    expect(defaultWslProgram('win32').toLowerCase()).toMatch(/[\\/]system32[\\/]wsl\.exe$/);
    expect(defaultWslProgram('linux')).toBe('wsl');
  });

  it.runIf(process.platform === 'win32')('starts it with that wsl.exe when none is given', () => {
    const plain = new SessionManager({
      ptyFactory: ptys.factory,
      now: new FakeClock().now,
      config: () => defaultConfig(),
      port: 7717,
      hookToken: 'hook-token',
      hookScriptPath: '/pkg/dist/hook/hook.js',
      statusScriptPath: '/pkg/dist/hook/statusline.js',
      builtins: () => [],
      gitOf: async () => null,
      headOf: () => null,
      findConversation: () => null,
      findWslConversation: (id) => (id.toLowerCase() === ID ? inWsl : null),
    });
    expect(plain.create({ resume: ID }).command).toBe(defaultWslProgram('win32'));
  });

  it('never continues the Windows copy of a conversation chosen in a distribution that does not hold it', () => {
    const onWindows: Conversation = { id: ID, title: 'Windows copy', cwd: home.dir(), updatedAt: 9 };
    const both = new SessionManager({
      ptyFactory: ptys.factory,
      now: new FakeClock().now,
      config: () => defaultConfig(),
      port: 7717,
      hookToken: 'hook-token',
      hookScriptPath: '/pkg/dist/hook/hook.js',
      statusScriptPath: '/pkg/dist/hook/statusline.js',
      builtins: () => [],
      gitOf: async () => null,
      headOf: () => null,
      findConversation: () => onWindows,
      findWslConversation: (id, distro) => (id.toLowerCase() === ID && distro === 'Ubuntu-22.04' ? inWsl : null),
      wslProgram: 'wsl',
    });
    // Listed in the distribution: that one's copy, though Windows has one too.
    const chosen = both.create({ resume: ID, resumeWsl: 'Ubuntu-22.04' });
    expect(chosen).toMatchObject({ command: 'wsl', error: null, name: 'Fix the parser' });
    both.remove(chosen.id);
    // Chosen in a distribution that does not hold it (any more): not found, not the Windows copy.
    const other = both.create({ resume: ID, resumeWsl: 'Debian' });
    expect(other.status).toBe('exited');
    expect(other.error).toMatch(/not found/i);
    // Chosen with no distribution: the Windows copy, as before.
    const plain = both.create({ resume: ID });
    expect(plain).toMatchObject({ name: 'Windows copy', cwd: home.dir() });
    expect(plain.command).not.toBe('wsl');
  });

  it('continues it in its distribution and Linux folder, from a Windows folder', () => {
    const s = mgr.create({ resume: ID });
    expect(windowsAsked).toEqual([ID]);
    expect(s).toMatchObject({ kind: 'claude', status: 'idle', error: null, resumed: true, command: 'wsl', name: 'Fix the parser' });
    expect(s.args).toEqual(['-d', 'Ubuntu-22.04', '--cd', LINUX_CWD]);
    // The Linux folder does not exist for the Windows terminal: the session works from home.
    expect(s.cwd).toBe(homedir());

    const pty = ptys.last();
    expect(pty.opts.cwd).toBe(homedir());
    // The WSL launch reads the shim before starting Claude Code in a login shell.
    expect(pty.launch.args).toEqual(['-d', 'Ubuntu-22.04', '--cd', LINUX_CWD, '--exec', 'sh', '-lc', '. "$SHELLYARD_WSL_SH"\nclaude']);
    const shim = pty.opts.env.SHELLYARD_WSL_SH!;
    expect(shim.startsWith(join(home.dir(), 'run'))).toBe(true);
    expect(readFileSync(shim, 'utf8')).toContain(`--resume '${ID}'`);
    expect(mgr.openConversations().get(ID)).toBe(s.id);
  });

  it('starts it from the folder asked for, when that is a Windows one', () => {
    const work = join(home.dir(), 'work');
    mkdirSync(work);
    const s = mgr.create({ resume: ID, cwd: work });
    expect(s.cwd).toBe(work);
    expect(s.args).toEqual(['-d', 'Ubuntu-22.04', '--cd', LINUX_CWD]);
  });

  it('says so when neither Windows nor WSL knows the conversation', () => {
    const s = mgr.create({ resume: 'ffffffff-ffff-ffff-ffff-ffffffffffff' });
    expect(s.status).toBe('exited');
    expect(s.error).toMatch(/not found/i);
    expect(ptys.ptys).toHaveLength(0);
  });

  it('counts a session that Linux may continue as resumed, so its earlier spending is not counted again', () => {
    const s = mgr.create({ kind: 'claude', command: 'wsl', args: ['-d', 'Ubuntu-22.04', '--', 'bash', '-lic', 'claude'] }, { continueConversation: ID });
    expect(s).toMatchObject({ status: 'idle', error: null, resumed: true });
    expect(mgr.conversationOf(s.id)).toBe(ID);
  });

  it('takes a session brought back as a new one when Linux found no conversation to continue', () => {
    const s = mgr.create({ kind: 'claude', command: 'wsl', args: ['-d', 'Ubuntu-22.04', '--', 'bash', '-lic', 'claude'] }, { continueConversation: ID });
    mgr.startedFresh(s.id);
    expect(mgr.get(s.id)!.resumed).toBe(false);
    // Not said of a conversation the server itself continues.
    mgr.remove(s.id);
    const resumed = mgr.create({ resume: ID });
    mgr.startedFresh(resumed.id);
    expect(mgr.get(resumed.id)!.resumed).toBe(true);
  });

  it('takes a session whose launcher continues a conversation itself as resumed', () => {
    const s = mgr.create({ kind: 'claude', command: 'wsl', args: ['-d', 'Ubuntu-22.04', '--', 'bash', '-lic', 'claude --continue'] });
    expect(s.resumed).toBe(false);
    mgr.startedContinued(s.id);
    expect(mgr.get(s.id)!.resumed).toBe(true);
    // Only said of Claude Code in WSL: elsewhere the server knows what it started.
    const shell = mgr.create({ kind: 'shell', command: 'wsl', args: ['-d', 'Ubuntu-22.04'] });
    mgr.startedContinued(shell.id);
    expect(mgr.get(shell.id)!.resumed).toBe(false);
  });

  it('gives Claude Code the server’s own arguments through the shim, never to wsl.exe, and keeps them across a restart', () => {
    const args = ['-d', 'Ubuntu-22.04', '--', 'bash', '-lic', 'claude'];
    const s = mgr.create({ kind: 'claude', command: 'wsl', args }, { claudeArgs: ['--permission-mode', 'plan'] });
    expect(s.args).toEqual(args);
    expect(ptys.last().launch.args).toEqual(['-d', 'Ubuntu-22.04', '--', 'bash', '-lic', '. "$SHELLYARD_WSL_SH"\nclaude']);
    expect(readFileSync(ptys.last().opts.env.SHELLYARD_WSL_SH!, 'utf8')).toContain(`"$@" '--permission-mode' 'plan'`);
    const [saved] = mgr.restorable();
    expect(saved).toMatchObject({ args, claudeArgs: ['--permission-mode', 'plan'] });
    // Brought back: the same arguments, and the conversation continued if Linux holds it.
    mgr.remove(s.id);
    const again = reopenEntry(mgr, saved!, () => null);
    expect(again).toMatchObject({ status: 'idle', error: null, args });
    const shim = readFileSync(ptys.last().opts.env.SHELLYARD_WSL_SH!, 'utf8');
    expect(shim).toContain(`"$@" '--permission-mode' 'plan'`);
    expect(shim).toContain(`set -- --resume '${saved!.conversationId}' "$@"`);
    expect(mgr.restorable().find((e) => e.conversationId === saved!.conversationId)).toMatchObject({ claudeArgs: ['--permission-mode', 'plan'] });
    // A session given none saves none.
    const plain = mgr.create({ kind: 'claude', command: 'wsl', args });
    expect(mgr.restorable().find((e) => e.conversationId === plain.id)).not.toHaveProperty('claudeArgs');
  });

  it('continues a conversation of another configuration folder with that folder, after a restart too', () => {
    const other = '1f0e0d0c-0b0a-4908-8706-050403020100';
    const s = mgr.create({ resume: other }, { conversation: { ...inWsl, id: other, wslConfigDir: '/home/u/.claude-work' } });
    const line = `[ '/home/u/.claude-work' = "$HOME/.claude" ] || export CLAUDE_CONFIG_DIR='/home/u/.claude-work'; claude`;
    expect(s.args).toEqual(['-d', 'Ubuntu-22.04', '--cd', LINUX_CWD, '--exec', 'sh', '-lc', line]);
    expect(ptys.last().launch.args).toEqual(['-d', 'Ubuntu-22.04', '--cd', LINUX_CWD, '--exec', 'sh', '-lc', `. "$SHELLYARD_WSL_SH"\n${line}`]);
    const [saved] = mgr.restorable();
    mgr.remove(s.id);
    const again = reopenEntry(mgr, saved!, () => null);
    expect(again).toMatchObject({ status: 'idle', error: null, resumed: true });
    expect(ptys.last().launch.args).toEqual(['-d', 'Ubuntu-22.04', '--cd', LINUX_CWD, '--exec', 'sh', '-lc', `. "$SHELLYARD_WSL_SH"\n${line}`]);
    expect(readFileSync(ptys.last().opts.env.SHELLYARD_WSL_SH!, 'utf8')).toContain(`then unset SHELLYARD_WSL_FRESH; set -- --resume '${other}'`);
    // The usual folder is not named.
    const usual = mgr.create({ resume: ID }, { conversation: { ...inWsl, wslConfigDir: '/home/u/.claude' } });
    expect(usual.args).toEqual(['-d', 'Ubuntu-22.04', '--cd', LINUX_CWD]);
  });

  it('does not continue by its id a conversation another session holds', () => {
    const first = mgr.create({ resume: ID });
    const again = mgr.create({ kind: 'claude', command: 'wsl', args: ['-d', 'Ubuntu-22.04'] }, { continueConversation: ID });
    expect(again.status).toBe('exited');
    expect(again.error).toMatch(/already open/i);
    expect(mgr.openConversations().get(ID)).toBe(first.id);
    expect(ptys.ptys).toHaveLength(1);
  });
});
