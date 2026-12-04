import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupClaudeLaunch, ClaudeLaunchError, parseHookBody, prepareClaudeLaunch } from '../../src/server/claude-launch.js';
import { reduce } from '../../src/server/state.js';
import { isWslCommand, mergeWslenv, shellQuote, splitWslArgs, wslClaudeArgs, wslShimScript } from '../../src/server/wsl.js';
import { removeDir, useTempHome } from '../helpers.js';

const SOURCE = '. "$SHELLYARD_WSL_SH"; ';

describe('isWslCommand and splitWslArgs', () => {
  it('knows wsl by its name, with or without a folder or .exe', () => {
    expect(isWslCommand('wsl')).toBe(true);
    expect(isWslCommand('C:\\Windows\\System32\\WSL.EXE')).toBe(true);
    expect(isWslCommand('bash')).toBe(false);
    expect(isWslCommand('wslg')).toBe(false);
  });

  it("cuts wsl's own options from the command run inside, however it is given", () => {
    expect(splitWslArgs(['-d', 'U', '--cd', '/x', '--', 'bash', '-lic', 'claude'])).toEqual({ opts: ['-d', 'U', '--cd', '/x'], inner: ['bash', '-lic', 'claude'], form: 'dashdash' });
    expect(splitWslArgs(['-d', 'U', '-e', 'claude', '-c'])).toEqual({ opts: ['-d', 'U'], inner: ['claude', '-c'], form: 'exec' });
    expect(splitWslArgs(['-d', 'U', '-u', 'root', 'bash', '-c', 'x'])).toEqual({ opts: ['-d', 'U', '-u', 'root'], inner: ['bash', '-c', 'x'], form: 'bare' });
    expect(splitWslArgs(['-d', 'U', '--cd', '~'])).toEqual({ opts: ['-d', 'U', '--cd', '~'], inner: [], form: 'none' });
  });
});

describe('wslClaudeArgs', () => {
  it('reads the shim first in the -c string of a shell, leaving the command itself as it was', () => {
    expect(wslClaudeArgs(['-d', 'U', '--cd', '/home/u/x', '--', 'bash', '-lic', 'claude'])).toEqual({ args: ['-d', 'U', '--cd', '/home/u/x', '--', 'bash', '-lic', `${SOURCE}claude`] });
    expect(wslClaudeArgs(['-d', 'U', 'sh', '-c', 'cd x && claude --verbose'])).toEqual({ args: ['-d', 'U', 'sh', '-c', `${SOURCE}cd x && claude --verbose`] });
    expect(wslClaudeArgs(['--exec', 'zsh', '-ic', 'claude'])).toEqual({ args: ['--exec', 'zsh', '-ic', `${SOURCE}claude`] });
  });

  it('runs claude given directly through sh, its arguments untouched and its path kept', () => {
    const DIRECT = `SHELLYARD_CLAUDE_BIN="$0"; ${SOURCE}claude "$@"`;
    expect(wslClaudeArgs(['-d', 'U', '--', 'claude', '--model', 'opus[1m]', 'a b'])).toEqual({
      args: ['-d', 'U', '--exec', 'sh', '-c', DIRECT, 'claude', '--model', 'opus[1m]', 'a b'],
    });
    expect(wslClaudeArgs(['-e', '/opt/claude/bin/claude'])).toEqual({ args: ['--exec', 'sh', '-c', DIRECT, '/opt/claude/bin/claude'] });
  });

  it('starts Claude Code in the distribution when the launcher names no command', () => {
    expect(wslClaudeArgs(['-d', 'U', '--cd', '~'])).toEqual({ args: ['-d', 'U', '--cd', '~', '--exec', 'sh', '-lc', `${SOURCE}claude`] });
  });

  it('refuses what it cannot follow, rather than start a Claude that reports nothing', () => {
    expect(wslClaudeArgs(['--', 'fish', '-c', 'claude'])).toHaveProperty('error');
    expect(wslClaudeArgs(['--', 'bash'])).toHaveProperty('error');
    expect(wslClaudeArgs(['--', 'htop'])).toHaveProperty('error');
  });
});

describe('mergeWslenv and shellQuote', () => {
  it('adds the names once, keeping what was there and its flags', () => {
    expect(mergeWslenv(undefined, ['A', 'B/p'])).toBe('A:B/p');
    expect(mergeWslenv('USERPROFILE/p:A/u', ['A', 'B/p'])).toBe('USERPROFILE/p:A/u:B/p');
  });

  it('quotes any value as one word', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote('C:\\Program Files\\x')).toBe(`'C:\\Program Files\\x'`);
  });
});

describe('prepareClaudeLaunch for WSL', () => {
  const home = useTempHome();
  const base = { sessionId: 'sess-w', port: 7717, hookToken: 'tok', hookScriptPath: "C:\\Users\\O'Brien\\hook.js", statusScriptPath: 'C:\\pkg\\statusline.js', model: null };

  it('runs the hooks with the Windows Node through interop, and hands the variables over WSLENV', () => {
    const out = prepareClaudeLaunch({ ...base, extraArgs: ['-d', 'U', '--', 'bash', '-lic', 'claude'], wsl: { wslenv: 'MINE/p' } });
    expect(out.args).toEqual(['-d', 'U', '--', 'bash', '-lic', `${SOURCE}claude`]);
    const settings = JSON.parse(readFileSync(out.settingsPath, 'utf8'));
    expect(settings.hooks.Stop[0].hooks[0].command).toBe(`"$SHELLYARD_NODE" 'C:\\Users\\O'\\''Brien\\hook.js'`);
    expect(settings.statusLine.command).toBe(`"$SHELLYARD_NODE" 'C:\\pkg\\statusline.js'`);
    expect(out.env).toMatchObject({
      SHELLYARD_SESSION_ID: 'sess-w',
      SHELLYARD_PORT: '7717',
      SHELLYARD_HOOK_TOKEN: 'tok',
      SHELLYARD_STATUS_FORWARD_ONLY: '1',
      SHELLYARD_NODE: process.execPath,
      SHELLYARD_CLAUDE_SETTINGS: out.settingsPath,
      SHELLYARD_WSL_SH: join(home.dir(), 'run', 'sess-w.wsl.sh'),
    });
    expect(out.env.WSLENV!.split(':')).toEqual(['MINE/p', 'SHELLYARD_SESSION_ID', 'SHELLYARD_PORT', 'SHELLYARD_HOOK_TOKEN', 'SHELLYARD_STATUS_FORWARD_ONLY', 'WSL_DISTRO_NAME', 'SHELLYARD_WSL_SH/p', 'SHELLYARD_CLAUDE_SETTINGS/p', 'SHELLYARD_NODE/p']);
    // The token stays out of the shim: files on Windows drives are readable by all in Linux.
    expect(readFileSync(out.env.SHELLYARD_WSL_SH!, 'utf8')).not.toContain('tok');
    cleanupClaudeLaunch('sess-w');
    expect(existsSync(out.env.SHELLYARD_WSL_SH!)).toBe(false);
    expect(existsSync(out.settingsPath)).toBe(false);
  });

  it('says why a command line cannot be followed', () => {
    expect(() => prepareClaudeLaunch({ ...base, extraArgs: ['--', 'htop'], wsl: { wslenv: undefined } })).toThrow(ClaudeLaunchError);
  });
});

/** sh, where there is one (Git Bash on Windows): the shim is run for real, with a stand-in claude. */
function findSh(): string | null {
  for (const sh of ['sh', 'C:\\Program Files\\Git\\bin\\sh.exe']) if (spawnSync(sh, ['-c', 'exit 0']).status === 0) return sh;
  return null;
}
const sh = findSh();

describe.skipIf(!sh)('the shim, run in sh', () => {
  const run = (shim: string, command: string, setup: (home: string) => void = () => undefined, shell: { options?: string[]; env?: Record<string, string> } = {}): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sy-shim-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'claude'), '#!/bin/sh\nprintf "[%s]" "$@"\necho\n');
      chmodSync(join(bin, 'claude'), 0o755);
      writeFileSync(join(dir, 'shim.sh'), shim);
      setup(dir);
      const res = spawnSync(sh!, [...(shell.options ?? []), '-c', `. ./shim.sh; ${command}`], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`, HOME: dir, CLAUDE_CONFIG_DIR: '', SHELLYARD_CLAUDE_SETTINGS: '/s.json', ...shell.env },
      });
      return res.stdout.trim();
    } finally {
      removeDir(dir);
    }
  };
  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

  it('adds the settings, the conversation and the model to the first claude only', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: "opus[1m]" });
    expect(run(shim, 'claude "a b"; claude again')).toBe(`[--settings][/s.json][--model][opus[1m]][--session-id][${ID}][a b]\n[--settings][/s.json][again]`);
  });

  it('leaves the conversation to Claude Code when told to continue or resume one', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    expect(run(shim, 'claude --continue')).toBe('[--settings][/s.json][--continue]');
    expect(run(shim, 'claude -r abc')).toBe('[--settings][/s.json][-r][abc]');
  });

  it('continues a conversation brought back after a restart only if Linux holds its transcript', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'if-present', model: null });
    expect(run(shim, 'claude')).toBe(`[--settings][/s.json][--session-id][${ID}]`);
    const withTranscript = (dir: string): void => {
      mkdirSync(join(dir, '.claude', 'projects', '-home-u-x'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'projects', '-home-u-x', `${ID}.jsonl`), '{}\n');
    };
    expect(run(shim, 'claude', withTranscript)).toBe(`[--settings][/s.json][--resume][${ID}]`);
  });

  it('defines the function in an interactive shell whose profile makes claude an alias', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    // The alias is read before the shim (sh reads $ENV as bash reads ~/.bashrc); what it adds is kept.
    const out = run(shim, 'claude x', (dir) => writeFileSync(join(dir, 'rc.sh'), "alias claude='claude --mine'\n"), { options: ['-i'], env: { ENV: './rc.sh' } });
    expect(out).toBe(`[--settings][/s.json][--session-id][${ID}][--mine][x]`);
  });

  it('runs the program an alias names by its path, with the settings', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    const setup = (dir: string): void => {
      writeFileSync(join(dir, 'own-claude'), '#!/bin/sh\nprintf "own"\nprintf "[%s]" "$@"\necho\n');
      chmodSync(join(dir, 'own-claude'), 0o755);
      writeFileSync(join(dir, 'rc.sh'), "alias claude='./own-claude --mine'\n");
    };
    // On a line of its own, read after the shim: the function runs, and starts that program.
    const out = run(shim, ':\nclaude x', setup, { options: ['-i'], env: { ENV: './rc.sh' } });
    expect(out).toBe(`own[--settings][/s.json][--session-id][${ID}][x]`);
  });

  it('runs the claude the launcher named by its path', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    // Not on PATH under that name: only the path given reaches it.
    const own = (dir: string): void => {
      writeFileSync(join(dir, 'own-claude'), '#!/bin/sh\nprintf "own"\necho\n');
      chmodSync(join(dir, 'own-claude'), 0o755);
    };
    expect(run(shim, 'SHELLYARD_CLAUDE_BIN=./own-claude; claude', own)).toBe('own');
  });
});

describe('SessionEnd', () => {
  it('puts a Claude session back to a plain running process when Claude Code exits', () => {
    expect(reduce('claude', { status: 'attention', reason: 'finished' }, { type: 'hook', name: 'SessionEnd' })).toEqual({ status: 'running', reason: null });
    expect(reduce('claude', { status: 'running', reason: null }, { type: 'hook', name: 'UserPromptSubmit' })).toEqual({ status: 'working', reason: null });
  });

  it('ignores the end of one conversation that another follows in the same Claude Code', () => {
    expect(parseHookBody({ hook_event_name: 'SessionEnd', reason: 'clear' })).toMatchObject({ ignore: true });
    expect(parseHookBody({ hook_event_name: 'SessionEnd', reason: 'resume' })).toMatchObject({ ignore: true });
    expect(parseHookBody({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' })).toEqual({ name: 'SessionEnd', idleReminder: false });
  });
});
