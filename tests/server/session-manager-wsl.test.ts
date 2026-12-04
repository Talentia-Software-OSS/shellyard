import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../../src/server/config.js';
import { SessionManager } from '../../src/server/session-manager.js';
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
    });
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

  it('does not continue by its id a conversation another session holds', () => {
    const first = mgr.create({ resume: ID });
    const again = mgr.create({ kind: 'claude', command: 'wsl', args: ['-d', 'Ubuntu-22.04'] }, { continueConversation: ID });
    expect(again.status).toBe('exited');
    expect(again.error).toMatch(/already open/i);
    expect(mgr.openConversations().get(ID)).toBe(first.id);
    expect(ptys.ptys).toHaveLength(1);
  });
});
