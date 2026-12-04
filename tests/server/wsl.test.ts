import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupClaudeLaunch, ClaudeLaunchError, parseHookBody, prepareClaudeLaunch } from '../../src/server/claude-launch.js';
import { reduce } from '../../src/server/state.js';
import { claudeByPath, isWslCommand, mergeWslenv, shellQuote, splitWslArgs, wslClaudeArgs, wslShimScript } from '../../src/server/wsl.js';
import { removeDir, useTempHome } from '../helpers.js';

const SOURCE = '. "$SHELLYARD_WSL_SH"\n';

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

  it('takes `~` (start in the home folder) for an option of wsl, not for the command', () => {
    expect(splitWslArgs(['~', '-d', 'U', '--', 'bash', '-lic', 'claude'])).toEqual({ opts: ['~', '-d', 'U'], inner: ['bash', '-lic', 'claude'], form: 'dashdash' });
    expect(wslClaudeArgs(['~'])).toEqual({ args: ['~', '--exec', 'sh', '-lc', `${SOURCE}claude`] });
    // Only as the first word: after an option wsl itself takes it for the command to run.
    expect(splitWslArgs(['-d', 'U', '~', 'bash', '-c', 'x'])).toEqual({ opts: ['-d', 'U'], inner: ['~', 'bash', '-c', 'x'], form: 'bare' });
    expect(wslClaudeArgs(['-d', 'U', '~'])).toHaveProperty('error');
  });
});

describe('wslClaudeArgs', () => {
  it('reads the shim first in the -c string of a shell, leaving the command itself as it was', () => {
    expect(wslClaudeArgs(['-d', 'U', '--cd', '/home/u/x', '--', 'bash', '-lic', 'claude'])).toEqual({ args: ['-d', 'U', '--cd', '/home/u/x', '--', 'bash', '-lic', `${SOURCE}claude`] });
    expect(wslClaudeArgs(['-d', 'U', 'sh', '-c', 'cd x && claude --verbose'])).toEqual({ args: ['-d', 'U', 'sh', '-c', `${SOURCE}cd x && claude --verbose`] });
    expect(wslClaudeArgs(['--exec', 'zsh', '-ic', 'claude'])).toEqual({ args: ['--exec', 'zsh', '-ic', `${SOURCE}claude`] });
  });

  it('runs claude given directly through sh, its arguments untouched and its path kept', () => {
    const DIRECT = `SHELLYARD_CLAUDE_BIN="$0"; ${SOURCE}shellyard_claude "$@"`;
    expect(wslClaudeArgs(['-d', 'U', '--', 'claude', '--model', 'opus[1m]', 'a b'])).toEqual({
      args: ['-d', 'U', '--exec', 'sh', '-c', DIRECT, 'claude', '--model', 'opus[1m]', 'a b'],
    });
    expect(wslClaudeArgs(['-e', '/opt/claude/bin/claude'])).toEqual({ args: ['--exec', 'sh', '-c', DIRECT, '/opt/claude/bin/claude'] });
  });

  it('leads a claude started by its path, or through exec, back to the shim', () => {
    const to = (path: string): string => `shellyard_at run ${path}`;
    expect(claudeByPath('~/.local/bin/claude')).toBe(to('~/.local/bin/claude'));
    expect(claudeByPath('cd x && /opt/c/claude --foo')).toBe(`cd x && ${to('/opt/c/claude')} --foo`);
    expect(claudeByPath('D=/opt; FOO=1 $D/claude; ${D}/claude|cat')).toBe(`D=/opt; FOO=1 ${to('$D/claude')}; ${to('${D}/claude')}|cat`);
    expect(claudeByPath('if true; then ./claude; fi\n(./bin/claude)')).toBe(`if true; then ${to('./claude')}; fi\n(${to('./bin/claude')})`);
    expect(claudeByPath('exec claude -c')).toBe('shellyard_at exec claude -c');
    expect(claudeByPath('cd x && exec  ~/bin/claude')).toBe('cd x && shellyard_at exec ~/bin/claude');
    expect(wslClaudeArgs(['--', 'bash', '-lic', '~/.local/bin/claude'])).toEqual({ args: ['--', 'bash', '-lic', `${SOURCE}${to('~/.local/bin/claude')}`] });
  });

  it('leaves alone what is not a command, and a line it cannot read', () => {
    for (const line of [
      'claude',
      'claude --resume; claude',
      // Not in the place of a command.
      'cd /opt/claude && ./run',
      'ls ~/bin/claude',
      'echo exec claude',
      'exec -a name claude',
      'exec env claude',
      'command -v claude',
      'env -i claude',
      'env FOO=1 node x.js',
      // Quoted, or holding what is not read here.
      '"$HOME/bin/claude"x',
      "echo 'a; /x/claude'; echo \"/y/claude\"",
      'cd $(pwd) && /x/claude',
      'echo "$(pwd)"; /x/claude',
      'x=`pwd`; /x/claude',
      '/x/claude <<EOF\nhi\nEOF',
      '/x/claude # the real one',
      "echo 'open; /x/claude",
      'case $x in a) /x/claude;; esac',
      'case $x in /bin/x) echo no;; /usr/bin/claude) echo yes;; esac',
      'case a in (/usr/bin/claude) echo yes;; esac',
      // time is a program of its own in sh, and a file is where output goes.
      'time /x/claude',
      'echo hi >& /tmp/out/claude',
      '/opt/claude-code/run',
    ]) {
      expect(claudeByPath(line), line).toBe(line);
    }
    // The ways that run no function, and a path in quotes.
    expect(claudeByPath('command claude -c')).toBe('shellyard_at run claude -c');
    expect(claudeByPath('cd x && command /opt/c/claude')).toBe('cd x && shellyard_at run /opt/c/claude');
    expect(claudeByPath('env claude')).toBe('shellyard_at run claude');
    expect(claudeByPath('env FOO=1 BAR=b claude --x')).toBe('FOO=1 BAR=b shellyard_at run claude --x');
    expect(claudeByPath('"$HOME/my tools/claude" --x')).toBe('shellyard_at run "$HOME/my tools/claude" --x');
    expect(claudeByPath("exec '/opt/a b/claude'")).toBe("shellyard_at exec '/opt/a b/claude'");
    // A quoted word before it does not hide the command that follows.
    expect(claudeByPath("cd 'a b' && /x/claude")).toBe("cd 'a b' && shellyard_at run /x/claude");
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
    expect(out.env.WSLENV!.split(':')).toEqual(['MINE/p', 'SHELLYARD_SESSION_ID', 'SHELLYARD_PORT', 'SHELLYARD_HOOK_TOKEN', 'SHELLYARD_STATUS_FORWARD_ONLY', 'WSL_DISTRO_NAME', 'SHELLYARD_WSL_FRESH', 'SHELLYARD_WSL_SH/p', 'SHELLYARD_CLAUDE_SETTINGS/p', 'SHELLYARD_NODE/p']);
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
      // As the server hands it over: the shim on a line of its own, then the launcher's command.
      const res = spawnSync(sh!, [...(shell.options ?? []), '-c', `. ./shim.sh\n${claudeByPath(command)}`], {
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
  /** A stand-in that says it is not the one on PATH, and what FOO it was given. */
  const OWN = '#!/bin/sh\nprintf "own:%s" "${FOO:-}"\nprintf "[%s]" "$@"\necho\n';

  it('adds the settings, the conversation and the model to the first claude only', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: "opus[1m]" });
    expect(run(shim, 'claude "a b"; claude again')).toBe(`[--settings][/s.json][--model][opus[1m]][--session-id][${ID}][a b]\n[--settings][/s.json][again]`);
  });

  it('leaves the conversation to Claude Code when told to continue or resume one', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    expect(run(shim, 'claude --continue')).toBe('[--settings][/s.json][--continue]');
    expect(run(shim, 'claude -r abc')).toBe('[--settings][/s.json][-r][abc]');
  });

  it('says that the launcher itself continues a conversation, whose earlier spending is not new', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    const said = (dir: string): void => {
      writeFileSync(join(dir, 'bin', 'claude'), '#!/bin/sh\necho "fresh=[${SHELLYARD_WSL_FRESH:-}]"\n');
    };
    expect(run(shim, 'claude --continue', said)).toBe('fresh=[0]');
    expect(run(shim, 'claude --resume abc', said)).toBe('fresh=[0]');
    // A conversation of the user's own choosing that is a new one says nothing.
    expect(run(shim, 'claude --session-id abc', said)).toBe('fresh=[]');
    expect(run(shim, 'claude', said)).toBe('fresh=[]');
    // Said for that one run, whose result is kept: a claude after it starts on its own.
    expect(run(shim, 'claude --continue; claude', said)).toBe('fresh=[0]\nfresh=[]');
    const failing = (dir: string): void => {
      writeFileSync(join(dir, 'bin', 'claude'), '#!/bin/sh\necho "fresh=[${SHELLYARD_WSL_FRESH:-}]"\n[ "$3" != --continue ]\n');
    };
    expect(run(shim, 'claude --continue || claude', failing)).toBe('fresh=[0]\nfresh=[]');
    expect(run(shim, 'claude --continue && echo went', failing)).toBe('fresh=[0]');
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
    // The function runs, and starts that program; what the alias adds is kept, on later lines too.
    const out = run(shim, 'claude x\nclaude y', setup, { options: ['-i'], env: { ENV: './rc.sh' } });
    expect(out).toBe(`own[--settings][/s.json][--session-id][${ID}][--mine][x]\nown[--settings][/s.json][--mine][y]`);
  });

  it('reads the path in an alias as the shell would, and leaves alone an alias that names no program', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    const setup = (alias: string) => (dir: string): void => {
      mkdirSync(join(dir, 'local'));
      writeFileSync(join(dir, 'local', 'claude'), '#!/bin/sh\nprintf "own"\nprintf "[%s]" "$@"\necho\n');
      chmodSync(join(dir, 'local', 'claude'), 0o755);
      writeFileSync(join(dir, 'rc.sh'), `alias claude='${alias}'\n`);
    };
    const shell = { options: ['-i'], env: { ENV: './rc.sh' } };
    // HOME is the folder of the test: the form the installer of Claude Code writes.
    expect(run(shim, 'claude x', setup('~/local/claude'), shell)).toBe(`own[--settings][/s.json][--session-id][${ID}][x]`);
    expect(run(shim, 'claude x', setup('$HOME/local/claude --mine'), shell)).toBe(`own[--settings][/s.json][--session-id][${ID}][--mine][x]`);
    // Not a program: the alias stays what it was, and so does what it runs.
    expect(run(shim, 'claude x', setup('echo other'), shell)).toBe('other x');
    expect(run(shim, 'claude x; echo after', setup('./nowhere/claude'), shell)).toBe('after');
  });

  it('follows a claude the launcher starts by its path, where and as the path is written', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    const own = (dir: string): void => {
      mkdirSync(join(dir, 'opt'));
      writeFileSync(join(dir, 'opt', 'claude'), '#!/bin/sh\nprintf "own"\nprintf "[%s]" "$@"\necho\n');
      chmodSync(join(dir, 'opt', 'claude'), 0o755);
    };
    const first = `own[--settings][/s.json][--session-id][${ID}]`;
    expect(run(shim, '~/opt/claude x', own)).toBe(`${first}[x]`);
    expect(run(shim, 'cd opt && ./claude x', own)).toBe(`${first}[x]`);
    expect(run(shim, 'D=$HOME/opt; $D/claude x && echo ok', own)).toBe(`${first}[x]\nok`);
    // The path counts for that one start: a later claude is the one on PATH.
    expect(run(shim, './opt/claude x; claude y', own)).toBe(`${first}[x]\n[--settings][/s.json][y]`);
    // An alias of the user's does not apply to a program named by its path.
    const aliased = (dir: string): void => {
      own(dir);
      writeFileSync(join(dir, 'rc.sh'), "alias claude='echo other'\n");
    };
    expect(run(shim, './opt/claude x', aliased, { options: ['-i'], env: { ENV: './rc.sh' } })).toBe(`${first}[x]`);
  });

  it('follows a claude started through command or env, or by a path in quotes', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    const first = `[--settings][/s.json][--session-id][${ID}]`;
    expect(run(shim, 'command claude x')).toBe(`${first}[x]`);
    expect(run(shim, 'env claude x')).toBe(`${first}[x]`);
    const says = (dir: string): void => {
      mkdirSync(join(dir, 'my tools'));
      writeFileSync(join(dir, 'my tools', 'claude'), OWN);
      chmodSync(join(dir, 'my tools', 'claude'), 0o755);
    };
    expect(run(shim, 'env FOO=1 "$HOME/my tools/claude" x', says)).toBe(`own:1${first}[x]`);
  });

  it('keeps the variables an alias sets in front of the program it names', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    const setup = (dir: string): void => {
      mkdirSync(join(dir, 'opt'));
      writeFileSync(join(dir, 'opt', 'claude'), OWN);
      chmodSync(join(dir, 'opt', 'claude'), 0o755);
      writeFileSync(join(dir, 'rc.sh'), "alias claude='FOO=1 BAR=2 ./opt/claude --mine'\n");
    };
    // Whether FOO is still set afterwards is the shell's own way with a function (an old bash
    // as sh keeps it), so only the start itself is looked at.
    const out = run(shim, 'claude x', setup, { options: ['-i'], env: { ENV: './rc.sh' } });
    expect(out).toBe(`own:1[--settings][/s.json][--session-id][${ID}][--mine][x]`);
  });

  it('follows a claude started through exec, which replaces the shell as asked', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null });
    expect(run(shim, 'exec claude x; echo not reached')).toBe(`[--settings][/s.json][--session-id][${ID}][x]`);
    expect(run(shim, 'cd bin && exec ./claude x; echo not reached')).toBe(`[--settings][/s.json][--session-id][${ID}][x]`);
    expect(run(shim, 'set -eu; exec claude x')).toBe(`[--settings][/s.json][--session-id][${ID}][x]`);
  });

  it('tells a new conversation from a continued one when brought back, for the status line to pass on', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'if-present', model: null });
    const said = (dir: string): void => {
      writeFileSync(join(dir, 'bin', 'claude'), '#!/bin/sh\necho "fresh=[${SHELLYARD_WSL_FRESH:-}]"\n');
    };
    expect(run(shim, 'claude', said)).toBe('fresh=[1]');
    expect(run(shim, 'claude', (dir) => {
      said(dir);
      mkdirSync(join(dir, '.claude', 'projects', '-home-u-x'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'projects', '-home-u-x', `${ID}.jsonl`), '{}\n');
    }, { env: { SHELLYARD_WSL_FRESH: '1' } })).toBe('fresh=[]');
    // Only a session brought back says so.
    expect(run(wslShimScript({ conversationId: ID, resume: 'never', model: null }), 'claude', said)).toBe('fresh=[]');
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
