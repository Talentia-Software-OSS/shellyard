import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hookPingProof } from '../../src/server/auth.js';
import { cleanupClaudeLaunch, ClaudeLaunchError, parseHookBody, prepareClaudeLaunch } from '../../src/server/claude-launch.js';
import { reduce } from '../../src/server/state.js';
import { claudeByPath, isWslCommand, mergeWslenv, shellQuote, splitWslArgs, wslClaudeArgs, wslClaudeWrapper, wslHookScript, wslResumeArgs, wslShimScript, wslStatusScript } from '../../src/server/wsl.js';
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

  it('continues a conversation of WSL with its configuration folder named, unless it is ~/.claude', () => {
    expect(wslResumeArgs('U', '/home/u/x')).toEqual(['-d', 'U', '--cd', '/home/u/x']);
    expect(wslResumeArgs('U', '/home/u/x', '/home/u/.claude')).toEqual(['-d', 'U', '--cd', '/home/u/x']);
    expect(wslResumeArgs('U', '/root', '/root/.claude')).toEqual(['-d', 'U', '--cd', '/root']);
    const line = `[ '/home/u/.claude-work' = "$HOME/.claude" ] || export CLAUDE_CONFIG_DIR='/home/u/.claude-work'; claude`;
    const args = wslResumeArgs('U', '/home/u/x', '/home/u/.claude-work');
    expect(args).toEqual(['-d', 'U', '--cd', '/home/u/x', '--exec', 'sh', '-lc', line]);
    // A command line wslClaudeArgs follows: the shim is read first, and claude is the shim's.
    expect(wslClaudeArgs(args)).toEqual({ args: ['-d', 'U', '--cd', '/home/u/x', '--exec', 'sh', '-lc', `${SOURCE}${line}`] });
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

  it('runs the hooks and the status line through scripts of its own, and hands the variables over WSLENV', () => {
    const out = prepareClaudeLaunch({ ...base, hookToken: 'tok-secret-1', extraArgs: ['-d', 'U', '--', 'bash', '-lic', 'claude'], wsl: { wslenv: 'MINE/p' } });
    expect(out.args).toEqual(['-d', 'U', '--', 'bash', '-lic', `${SOURCE}claude`]);
    const settings = JSON.parse(readFileSync(out.settingsPath, 'utf8'));
    expect(settings.hooks.Stop[0].hooks[0].command).toBe('sh "$SHELLYARD_WSL_HOOK"');
    // The one hook whose answer Claude Code reads stays with hook.js, which prints the decision.
    expect(settings.hooks.PermissionRequest[0].hooks[0].command).toBe(`"$SHELLYARD_NODE" 'C:\\Users\\O'\\''Brien\\hook.js'`);
    expect(settings.statusLine.command).toBe('sh "$SHELLYARD_WSL_STATUS"');
    const run = join(home.dir(), 'run');
    expect(out.env).toMatchObject({
      SHELLYARD_SESSION_ID: 'sess-w',
      SHELLYARD_PORT: '7717',
      SHELLYARD_HOOK_TOKEN: 'tok-secret-1',
      SHELLYARD_NODE: process.execPath,
      SHELLYARD_CLAUDE_SETTINGS: out.settingsPath,
      SHELLYARD_WSL_SH: join(run, 'sess-w.wsl.sh'),
      SHELLYARD_WSL_HOOK: join(run, 'sess-w.wsl-hook.sh'),
      SHELLYARD_WSL_STATUS: join(run, 'sess-w.wsl-status.sh'),
      SHELLYARD_WSL_BIN: join(run, 'sess-w.wsl-bin'),
    });
    expect(out.env.SHELLYARD_HOOK_PING).toMatch(/^[0-9a-f]{32}$/);
    expect(out.env.SHELLYARD_HOOK_PROOF).toBe(hookPingProof('tok-secret-1', out.env.SHELLYARD_HOOK_PING!));
    expect(out.env.WSLENV!.split(':')).toEqual([
      'MINE/p', 'SHELLYARD_SESSION_ID', 'SHELLYARD_PORT', 'SHELLYARD_HOOK_TOKEN', 'WSL_DISTRO_NAME', 'SHELLYARD_RUN', 'SHELLYARD_WSL_FRESH', 'SHELLYARD_CLAUDE_HOME', 'SHELLYARD_STATUSLINE',
      'SHELLYARD_HOOK_PING', 'SHELLYARD_HOOK_PROOF', 'SHELLYARD_WSL_SH/p', 'SHELLYARD_WSL_HOOK/p', 'SHELLYARD_WSL_STATUS/p', 'SHELLYARD_WSL_BIN/p', 'SHELLYARD_CLAUDE_SETTINGS/p', 'SHELLYARD_NODE/p',
    ]);
    const files = [out.settingsPath, out.env.SHELLYARD_WSL_SH!, out.env.SHELLYARD_WSL_HOOK!, out.env.SHELLYARD_WSL_STATUS!, join(out.env.SHELLYARD_WSL_BIN!, 'claude')];
    // The token stays out of every file: files on Windows drives are readable by all in Linux.
    for (const f of files) expect(readFileSync(f, 'utf8')).not.toContain('tok-secret-1');
    expect(readFileSync(out.env.SHELLYARD_WSL_HOOK!, 'utf8')).toContain("'http://127.0.0.1:7717/api/hooks/sess-w'");
    cleanupClaudeLaunch('sess-w');
    for (const f of [...files, out.env.SHELLYARD_WSL_BIN!]) expect(existsSync(f)).toBe(false);
  });

  it('forgets the first start of a run before, when the session starts again', () => {
    const first = prepareClaudeLaunch({ ...base, extraArgs: ['--', 'sh', '-c', 'claude'], wsl: { wslenv: undefined } });
    mkdirSync(join(first.env.SHELLYARD_WSL_BIN!, 'started'));
    const again = prepareClaudeLaunch({ ...base, extraArgs: ['--', 'sh', '-c', 'claude'], wsl: { wslenv: undefined } });
    expect(existsSync(join(again.env.SHELLYARD_WSL_BIN!, 'started'))).toBe(false);
    expect(again.env.SHELLYARD_HOOK_PING).not.toBe(first.env.SHELLYARD_HOOK_PING);
    cleanupClaudeLaunch('sess-w');
  });

  it('says why a command line cannot be followed', () => {
    expect(() => prepareClaudeLaunch({ ...base, extraArgs: ['--', 'htop'], wsl: { wslenv: undefined } })).toThrow(ClaudeLaunchError);
  });
});

/**
 * sh, where there is one: the shim is run for real, with a stand-in claude. On Windows only Git's
 * (MSYS) sh, whose paths and aliases the tests expect: another first on PATH (Cygwin's) would fail
 * them for reasons of its own, so Git's is looked for first and any other is skipped.
 */
function findSh(): string | null {
  if (process.platform !== 'win32') return spawnSync('sh', ['-c', 'exit 0']).status === 0 ? 'sh' : null;
  const fromGit = (): string | null => {
    const out = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
    // <root>/mingw64/libexec/git-core: Git's sh is <root>/usr/bin/sh.exe (bin/sh.exe is a launcher that
    // puts Git's own folders first on PATH, ahead of the stand-ins the tests put there).
    return out.status === 0 && out.stdout.trim() ? resolve(out.stdout.trim(), '..', '..', '..', 'usr', 'bin', 'sh.exe') : null;
  };
  const candidates = [fromGit(), join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'sh.exe'), 'sh'];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const kind = spawnSync(candidate, ['-c', 'uname -s'], { encoding: 'utf8' });
    if (kind.status === 0 && /^(MINGW|MSYS)/.test(kind.stdout.trim())) return candidate;
  }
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

  it('gives ShellYard’s own arguments to the first start only, after the launcher’s, so that they win', () => {
    const extra = ['--permission-mode', "it's plan"];
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: null, extra });
    const tail = "[--permission-mode][it's plan]";
    expect(run(shim, 'claude --permission-mode default x; claude y')).toBe(`[--settings][/s.json][--session-id][${ID}][--permission-mode][default][x]${tail}\n[--settings][/s.json][y]`);
    // A launcher choosing its conversation itself gets them too, on that first start only.
    expect(run(shim, 'claude --continue; claude y')).toBe(`[--settings][/s.json][--continue]${tail}\n[--settings][/s.json][y]`);
    expect(run(shim, 'claude --session-id abc')).toBe(`[--settings][/s.json][--session-id][abc]${tail}`);
    const restored = wslShimScript({ conversationId: ID, resume: 'if-present', model: null, extra });
    expect(run(restored, 'claude')).toBe(`[--settings][/s.json][--session-id][${ID}]${tail}`);
  });

  it('puts ShellYard’s own arguments before a `--` of the launcher’s, past which come words of the prompt', () => {
    const extra = ['--permission-mode', "it's plan"];
    const own = "[--permission-mode][it's plan]";
    const shim = wslShimScript({ conversationId: ID, resume: 'never', model: 'm', extra });
    const start = `[--settings][/s.json][--model][m][--session-id][${ID}]`;
    // Only the first `--` counts; the words after it stay as they were, spaces and all.
    expect(run(shim, 'claude --verbose -- "a b" -- c')).toBe(`${start}[--verbose]${own}[--][a b][--][c]`);
    expect(run(shim, "claude -- ''")).toBe(`${start}${own}[--][]`);
    expect(run(shim, 'claude --continue -- hi')).toBe(`[--settings][/s.json][--continue]${own}[--][hi]`);
    expect(run(shim, 'claude --session-id abc -- hi')).toBe(`[--settings][/s.json][--session-id][abc]${own}[--][hi]`);
    // A prompt that reads like an option is no choice of conversation.
    expect(run(shim, 'claude -- --continue')).toBe(`${start}${own}[--][--continue]`);
    // Brought back: the launcher's choice is taken out before the `--` only.
    const restored = wslShimScript({ conversationId: ID, resume: 'if-present', model: null, extra });
    const withTranscript = (dir: string): void => {
      mkdirSync(join(dir, '.claude', 'projects', 'p'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'projects', 'p', `${ID}.jsonl`), '{}\n');
    };
    expect(run(restored, 'claude -c -- -r "x y"', withTranscript)).toBe(`[--settings][/s.json][--resume][${ID}]${own}[--][-r][x y]`);
    // Without arguments of ShellYard's own, a `--` is left alone.
    expect(run(wslShimScript({ conversationId: ID, resume: 'never', model: null }), 'claude -- hi')).toBe(`[--settings][/s.json][--session-id][${ID}][--][hi]`);
  });

  describe('a launcher continuing a conversation itself, brought back after a restart', () => {
    const withTranscript = (dir: string): void => {
      mkdirSync(join(dir, '.claude', 'projects', '-home-u-x'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'projects', '-home-u-x', `${ID}.jsonl`), '{}\n');
    };
    const shim = wslShimScript({ conversationId: ID, resume: 'if-present', model: null });

    it('continues the conversation the session held, not the newest in the folder', () => {
      const resumed = `[--settings][/s.json][--resume][${ID}]`;
      expect(run(shim, 'claude --continue', withTranscript)).toBe(resumed);
      expect(run(shim, 'claude -c "a b" --verbose', withTranscript)).toBe(`${resumed}[a b][--verbose]`);
      // -r and --resume take the next word with them, unless it is an option.
      expect(run(shim, 'claude -r abc x', withTranscript)).toBe(`${resumed}[x]`);
      expect(run(shim, 'claude --resume --verbose', withTranscript)).toBe(`${resumed}[--verbose]`);
      expect(run(shim, 'claude --resume -c', withTranscript)).toBe(resumed);
      expect(run(shim, 'claude x --resume=abc --fork-session', withTranscript)).toBe(`${resumed}[x]`);
      expect(run(shim, "claude --continue '' 'it''s'", withTranscript)).toBe(`${resumed}[][its]`);
      // A second claude in the shell is left as it is.
      expect(run(shim, 'claude -c; claude -c', withTranscript)).toBe(`${resumed}\n[--settings][/s.json][-c]`);
    });

    it('says the conversation goes on, for that one run', () => {
      const said = (dir: string): void => {
        withTranscript(dir);
        writeFileSync(join(dir, 'bin', 'claude'), '#!/bin/sh\necho "fresh=[${SHELLYARD_WSL_FRESH:-}]"\n');
      };
      expect(run(shim, 'claude --continue; claude', said)).toBe('fresh=[0]\nfresh=[]');
    });

    it('leaves the launcher’s choice as it is when Linux no longer holds the transcript', () => {
      expect(run(shim, 'claude --continue x')).toBe('[--settings][/s.json][--continue][x]');
      expect(run(shim, 'claude -r abc')).toBe('[--settings][/s.json][-r][abc]');
    });

    it('reads the transcript where CLAUDE_CONFIG_DIR says', () => {
      const elsewhere = (dir: string): void => {
        mkdirSync(join(dir, 'cfg', 'projects', 'p'), { recursive: true });
        writeFileSync(join(dir, 'cfg', 'projects', 'p', `${ID}.jsonl`), '{}\n');
      };
      expect(run(shim, 'CLAUDE_CONFIG_DIR=./cfg; export CLAUDE_CONFIG_DIR; claude --continue', elsewhere)).toBe(`[--settings][/s.json][--resume][${ID}]`);
    });
  });

  it('continues a conversation of another configuration folder with that folder, unless it is the home’s own', () => {
    const shim = wslShimScript({ conversationId: ID, resume: 'always', model: null });
    const line = (configDir: string): string => wslResumeArgs('U', '/home/u/x', configDir).at(-1)!;
    const said = (dir: string): void => {
      writeFileSync(join(dir, 'bin', 'claude'), '#!/bin/sh\necho "dir=[${CLAUDE_CONFIG_DIR:-}]"; printf "[%s]" "$@"\n');
    };
    expect(run(shim, line("/w/it's cfg"), said, { env: { HOME: '/home/u' } })).toBe(`dir=[/w/it's cfg]\n[--settings][/s.json][--resume][${ID}]`);
    // The home's own folder, in a home ShellYard could not guess: nothing is set.
    expect(run(shim, line('/srv/u/.claude'), said, { env: { HOME: '/srv/u' } })).toBe(`dir=[]\n[--settings][/s.json][--resume][${ID}]`);
  });
});

/** A path as sh reads it: Git Bash names C:\x as /c/x. */
const posix = (p: string): string => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/') : p);
const STAND_IN = '#!/bin/sh\nprintf "[%s]" "$@"\necho\n';

describe.skipIf(!sh)('the scripts of a session in WSL, run in sh', () => {
  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  /** A folder with a stand-in claude on PATH, the shim, and ShellYard's own claude in its folder. */
  const session = (): { dir: string; env: Record<string, string>; write: (rel: string, text: string) => string; sh: (line: string, env?: Record<string, string>, input?: string) => string } => {
    const dir = mkdtempSync(join(tmpdir(), 'sy-wslrun-'));
    const write = (rel: string, text: string): string => {
      const file = join(dir, rel);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, text);
      chmodSync(file, 0o755);
      return file;
    };
    write('bin/claude', STAND_IN);
    write('shim.sh', wslShimScript({ conversationId: ID, resume: 'never', model: null }));
    write('sybin/claude', wslClaudeWrapper());
    // Where the shim copies ShellYard's own claude: inside the test's folder, removed with it.
    mkdirSync(join(dir, 'tmp'));
    const env: Record<string, string> = {
      ...process.env,
      PATH: `${join(dir, 'bin')}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`,
      HOME: dir,
      TMPDIR: posix(join(dir, 'tmp')),
      XDG_RUNTIME_DIR: '',
      SHELLYARD_WSL_COPY: '',
      CLAUDE_CONFIG_DIR: '',
      CLAUDECODE: '',
      SHELLYARD_CLAUDE_SETTINGS: '/s.json',
      SHELLYARD_WSL_SH: posix(join(dir, 'shim.sh')),
      SHELLYARD_WSL_BIN: posix(join(dir, 'sybin')),
    };
    const run = (line: string, extra: Record<string, string> = {}, input = ''): string =>
      // Each run is a launch of its own: what an earlier one started is forgotten, as the server does.
      spawnSync(sh!, ['-c', `rm -rf "$SHELLYARD_WSL_BIN/started"; . "$SHELLYARD_WSL_SH"\n${line}`], { cwd: dir, encoding: 'utf8', input, env: { ...env, ...extra } }).stdout.trim();
    return { dir, env, write, sh: run };
  };
  const first = `[--settings][/s.json][--session-id][${ID}]`;

  it('says where Claude Code keeps its configuration, for the status line to pass on', () => {
    const s = session();
    try {
      s.write('bin/claude', '#!/bin/sh\necho "home=[$SHELLYARD_CLAUDE_HOME]"\n');
      expect(s.sh('claude')).toBe(`home=[${s.sh('printf %s "$HOME"')}]`);
      expect(s.sh('CLAUDE_CONFIG_DIR=/x/cfg; export CLAUDE_CONFIG_DIR; claude')).toBe('home=[/x/cfg]');
      // A relative one, from the folder Claude Code starts in: the server takes whole paths only.
      const here = s.sh('printf %s "$PWD"');
      expect(s.sh('CLAUDE_CONFIG_DIR=./cfg; export CLAUDE_CONFIG_DIR; claude')).toBe(`home=[${here}/cfg]`);
      expect(s.sh('CLAUDE_CONFIG_DIR=cfg; export CLAUDE_CONFIG_DIR; claude')).toBe(`home=[${here}/cfg]`);
    } finally {
      removeDir(s.dir);
    }
  });

  it('names each start of Claude Code a run of its own, in the shell and through a script alike', () => {
    const s = session();
    try {
      s.write('bin/claude', '#!/bin/sh\necho "run=[$SHELLYARD_RUN]"\n');
      s.write('start.sh', '#!/bin/sh\nclaude "$@"\n');
      const runs = s.sh('claude; claude; ./start.sh; exec claude').split('\n');
      expect(runs).toHaveLength(4);
      for (const r of runs) expect(r).toMatch(/^run=\[[A-Za-z0-9._-]{1,64}\]$/);
      expect(new Set(runs).size).toBe(4);
    } finally {
      removeDir(s.dir);
    }
  });

  it('starts Claude Code the same way when a script of the user’s starts it, the first start taking the conversation', () => {
    const s = session();
    try {
      s.write('start.sh', '#!/bin/sh\nclaude "$@"\n');
      expect(s.sh('./start.sh x')).toBe(`${first}[x]`);
      expect(s.sh('./start.sh x; ./start.sh y')).toBe(`${first}[x]\n[--settings][/s.json][y]`);
      // Shared with the shell's own function, whichever comes first, and the settings given once.
      expect(s.sh('claude x; ./start.sh y')).toBe(`[--settings][/s.json][y]`.replace(/^/, `${first}[x]\n`));
      expect(s.sh('./start.sh x; claude y')).toBe(`${first}[x]\n[--settings][/s.json][y]`);
    } finally {
      removeDir(s.dir);
    }
  });

  it('puts a copy of its own claude in a folder of Linux first on PATH, once, not ShellYard’s folder on a Windows drive', () => {
    const s = session();
    try {
      const bin = posix(join(s.dir, 'sybin'));
      const tmp = posix(join(s.dir, 'tmp'));
      const look = 'printf "%s\\n" "${PATH%%:*}" "$SHELLYARD_WSL_COPY"; case ":$PATH:" in *":$SHELLYARD_WSL_BIN:"*) echo bin-on-path ;; esac';
      const [first, copy, ...rest] = s.sh(look).split('\n');
      expect(first).toBe(copy);
      expect(copy).toMatch(new RegExp(`^${tmp}/shellyard\\.[A-Za-z0-9]{6}$`));
      expect(rest).toEqual([]);
      expect(readFileSync(join(s.dir, 'tmp', copy!.slice(tmp.length + 1), 'claude'), 'utf8')).toBe(wslClaudeWrapper());
      // Read again, in the same shell or in a child of it: nothing more on PATH, no other copy.
      const again = s.sh(`. "$SHELLYARD_WSL_SH"; sh -c '. "$SHELLYARD_WSL_SH"; printf "%s" "$PATH"' | tr : '\\n' | grep -c '/shellyard\\.'; ls tmp | wc -l`);
      expect(again.split(/\s+/)).toEqual(['1', '2']);
      // The copy finds the real claude past itself even with nothing of ShellYard's to say where it is.
      s.write('start.sh', '#!/bin/sh\nclaude "$@"\n');
      expect(s.sh('SHELLYARD_WSL_SH= SHELLYARD_WSL_BIN= SHELLYARD_WSL_COPY= ./start.sh x')).toBe('[x]');
      // The first start is still marked in ShellYard's folder, which the server empties.
      expect(s.sh('./start.sh x; ls "$SHELLYARD_WSL_BIN"')).toBe(`${`[--settings][/s.json][--session-id][${ID}]`}[x]\nclaude\nstarted`);
      // A copy gone since leaves ShellYard's folder to it.
      expect(s.sh(`rm -rf "$SHELLYARD_WSL_COPY"; . "$SHELLYARD_WSL_SH"; ./start.sh x; printf "%s" "\${PATH%%:*}"`)).toBe(`${`[--settings][/s.json][--session-id][${ID}]`}[x]\n${bin}`);
    } finally {
      removeDir(s.dir);
    }
  });

  it('prefers the user’s runtime folder for the copy, and falls back to ShellYard’s folder when no copy can be made', () => {
    const s = session();
    try {
      const look = 'printf "%s|%s" "${PATH%%:*}" "${SHELLYARD_WSL_COPY:-}"';
      const runtime = join(s.dir, 'runtime');
      mkdirSync(runtime);
      // As WSL sets it, with a slash at its end.
      const [first, copy] = s.sh(look, { XDG_RUNTIME_DIR: `${posix(runtime)}/` }).split('|');
      expect(copy).toMatch(new RegExp(`^${posix(runtime)}/shellyard\\.[A-Za-z0-9]{6}$`));
      expect(first).toBe(copy);
      // A runtime folder that is not there: /tmp (here TMPDIR) instead.
      expect(s.sh(look, { XDG_RUNTIME_DIR: '/nowhere/run' }).split('|')[1]).toMatch(/\/tmp\/shellyard\./);
      // Nowhere to copy to: ShellYard's folder, as before, and Claude Code still found through it.
      const bin = posix(join(s.dir, 'sybin'));
      expect(s.sh(look, { TMPDIR: '/nowhere/tmp' })).toBe(`${bin}|`);
      s.write('start.sh', '#!/bin/sh\nclaude "$@"\n');
      expect(s.sh('./start.sh x', { TMPDIR: '/nowhere/tmp' })).toBe(`[--settings][/s.json][--session-id][${ID}][x]`);
    } finally {
      removeDir(s.dir);
    }
  });

  it('gives a script of the user’s the first start’s own arguments, and a restored conversation, only once', () => {
    const s = session();
    try {
      s.write('start.sh', '#!/bin/sh\nclaude "$@"\n');
      s.write('shim.sh', wslShimScript({ conversationId: ID, resume: 'if-present', model: null, extra: ['--permission-mode', 'plan'] }));
      expect(s.sh('./start.sh x; ./start.sh y')).toBe(`${first}[x][--permission-mode][plan]\n[--settings][/s.json][y]`);
      expect(s.sh('claude x; ./start.sh y')).toBe(`${first}[x][--permission-mode][plan]\n[--settings][/s.json][y]`);
      // Linux holds the conversation: a script continuing one itself continues the session's.
      s.write(`.claude/projects/p/${ID}.jsonl`, '{}\n');
      const resumed = `[--settings][/s.json][--resume][${ID}]`;
      expect(s.sh('./start.sh -r abc x; ./start.sh -c')).toBe(`${resumed}[x][--permission-mode][plan]\n[--settings][/s.json][-c]`);
    } finally {
      removeDir(s.dir);
    }
  });

  it('leaves Claude Code’s own children, and a claude of the user’s that starts the real one, as they are', () => {
    const s = session();
    try {
      s.write('start.sh', '#!/bin/sh\nclaude "$@"\n');
      expect(s.sh('./start.sh x', { CLAUDECODE: '1' })).toBe('[x]');
      // A program of the user's named claude, before the real one, that starts it through PATH
      // with its own folder taken out (as it must, or it would start itself).
      s.write('mine/claude', '#!/bin/sh\nprintf mine\nPATH=$(printf %s "$PATH" | sed "s#[^:]*/mine:##")\nexec claude "$@"\n');
      const sep = process.platform === 'win32' ? ';' : ':';
      const mine = { PATH: [join(s.dir, 'mine'), join(s.dir, 'bin'), process.env.PATH].join(sep) };
      expect(s.sh('claude x', mine)).toBe(`mine${first}[x]`);
      expect(s.sh('./start.sh x', mine)).toBe(`mine${first}[x]`);
    } finally {
      removeDir(s.dir);
    }
  });

  it('sends a hook with curl only where the shim heard the server, the token kept off the command line', () => {
    const s = session();
    try {
      s.write('hook.sh', wslHookScript({ hookScript: 'C:\\pkg\\hook.js', url: 'http://127.0.0.1:7717/api/hooks/sess-1' }));
      // Stand-ins: curl says what it was given, as arguments, as its configuration, and as input.
      s.write('bin/curl', '#!/bin/sh\nprintf "curl"; printf "[%s]" "$@"; echo; echo "config=$(cat /dev/fd/3)"; echo "input=$(cat)"\n');
      s.write('node.sh', '#!/bin/sh\nprintf "node"; printf "[%s]" "$@"; echo; echo "input=$(cat)"\n');
      const env = { SHELLYARD_HOOK_TOKEN: 'secret-tok', WSL_DISTRO_NAME: 'Ubuntu', SHELLYARD_NODE: posix(join(s.dir, 'node.sh')) };
      const viaCurl = s.sh('sh ./hook.sh > out.txt; echo "exit=$?"; cat out.txt; cat curl.txt 2>/dev/null', { ...env, SHELLYARD_LINUX_FWD: '1' }, '{"hook_event_name":"Stop"}');
      // curl's own output goes nowhere: Claude Code reads a hook's output.
      expect(viaCurl).toBe('exit=0');
      s.write('bin/curl', '#!/bin/sh\n{ printf "curl"; printf "[%s]" "$@"; echo; echo "config=$(cat /dev/fd/3)"; echo "input=$(cat)"; } > curl.txt\nexit 2\n');
      const said = s.sh('sh ./hook.sh; echo "exit=$?"; cat curl.txt', { ...env, SHELLYARD_LINUX_FWD: '1' }, '{"hook_event_name":"Stop"}');
      expect(said).toContain('exit=0');
      expect(said).toContain("[-q][-s][-o][/dev/null][--noproxy][*][--max-time][2][-K][/dev/fd/3][-H][content-type: application/json][-H][x-shellyard-wsl-distro: Ubuntu][-H][x-shellyard-run: ][--data-binary][@-][http://127.0.0.1:7717/api/hooks/sess-1]");
      // The run of Claude Code sending it, as the shim named it.
      expect(s.sh('sh ./hook.sh; cat curl.txt', { ...env, SHELLYARD_LINUX_FWD: '1', SHELLYARD_RUN: 'run-7' }, '{"hook_event_name":"Stop"}')).toContain('[-H][x-shellyard-run: run-7]');
      expect(said).toContain('config=header = "x-shellyard-hook-token: secret-tok"');
      expect(said).toContain('input={"hook_event_name":"Stop"}');
      expect(said.split('\n').find((l) => l.startsWith('curl'))).not.toContain('secret-tok');
      // Not heard: the Windows Node, as before.
      expect(s.sh('sh ./hook.sh', env, '{"x":1}')).toBe('node[C:\\pkg\\hook.js]\ninput={"x":1}');
    } finally {
      removeDir(s.dir);
    }
  });

  it('believes the server on Linux’s loopback only when it gives the answer expected', () => {
    const s = session();
    try {
      s.write('bin/curl', '#!/bin/sh\nfor a; do case "$a" in http*) echo "$a" >> pings.txt ;; esac; done\nprintf "%s" "$ANSWER"\n');
      const ask = 'shellyard_ping; echo "fwd=[${SHELLYARD_LINUX_FWD:-}]"; cat pings.txt';
      const env = { SHELLYARD_PORT: '7717', SHELLYARD_HOOK_PING: 'abc', SHELLYARD_HOOK_PROOF: 'right' };
      expect(s.sh(ask, { ...env, ANSWER: 'right' })).toBe('fwd=[1]\nhttp://127.0.0.1:7717/api/hook-ping/abc');
      expect(s.sh(ask, { ...env, ANSWER: 'wrong' })).toContain('fwd=[]');
      expect(s.sh(ask, { ...env, ANSWER: '' })).toContain('fwd=[]');
      // Asked as Claude Code starts, so its hooks inherit what was heard.
      s.write('bin/claude', '#!/bin/sh\necho "claude fwd=[${SHELLYARD_LINUX_FWD:-}]"\n');
      expect(s.sh('claude', { ...env, ANSWER: 'right' })).toBe('claude fwd=[1]');
    } finally {
      removeDir(s.dir);
    }
  });

  describe('the status line', () => {
    const statusline = resolve('src/hook/statusline.ts');
    const withStatus = (settings: unknown, extra: Record<string, string> = {}): string => {
      const s = session();
      try {
        s.write('status.sh', wslStatusScript(statusline));
        // The Windows Node through interop, here the Node running the tests.
        s.write('node.sh', `#!/bin/sh\ncd "${posix(process.cwd())}" && exec "${posix(process.execPath)}" --import tsx "$@"\n`);
        if (settings !== undefined) s.write('cfg/settings.json', typeof settings === 'string' ? settings : JSON.stringify(settings));
        return s.sh('sh ./status.sh; echo "|exit=$?"', { SHELLYARD_NODE: posix(join(s.dir, 'node.sh')), CLAUDE_CONFIG_DIR: posix(join(s.dir, 'cfg')), SHELL: '/bin/sh', ...extra }, '{"session_id":"abc"}');
      } finally {
        removeDir(s.dir);
      }
    };
    const line = (command: string): unknown => ({ statusLine: { type: 'command', command } });

    it('runs the status line of the user’s settings in Linux, with the payload, and prints its output', () => {
      expect(withStatus(line('tr a-z A-Z; printf " %s" "$SHELLYARD_STATUSLINE"'))).toBe('{"SESSION_ID":"ABC"} 1|exit=0');
    });

    it('runs it with /bin/sh, as Claude Code does, whatever the login shell is', () => {
      // A login shell that is no POSIX shell (here one that is not there at all) changes nothing.
      expect(withStatus(line('x=ok; echo "$x"'), { SHELL: '/usr/bin/fish-not-here' })).toBe('ok|exit=0');
    });

    it('prints nothing without settings, with a status line that fails, or when reached through itself', () => {
      expect(withStatus(undefined)).toBe('|exit=0');
      expect(withStatus('{ nope')).toBe('|exit=0');
      expect(withStatus(line('echo partial; exit 3'))).toBe('|exit=0');
      expect(withStatus(line('sh ./status.sh; echo after'))).toBe('after|exit=0');
      expect(withStatus(line('echo never'), { SHELLYARD_STATUSLINE: '1' })).toBe('|exit=0');
    });
  });
});

describe('SessionEnd', () => {
  it('puts a Claude session back to a plain running process when Claude Code exits', () => {
    expect(reduce('claude', { status: 'attention', reason: 'finished' }, { type: 'hook', name: 'SessionEnd' })).toEqual({ status: 'running', reason: null });
    expect(reduce('claude', { status: 'running', reason: null }, { type: 'hook', name: 'UserPromptSubmit' })).toEqual({ status: 'working', reason: null });
  });

  it('a Claude Code starting where one ended makes the session Claude again; elsewhere SessionStart changes nothing', () => {
    expect(reduce('claude', { status: 'running', reason: null }, { type: 'hook', name: 'SessionStart' })).toEqual({ status: 'idle', reason: null });
    expect(reduce('claude', { status: 'working', reason: null }, { type: 'hook', name: 'SessionStart' })).toEqual({ status: 'working', reason: null });
    expect(reduce('claude', { status: 'attention', reason: 'blocked' }, { type: 'hook', name: 'SessionStart' })).toEqual({ status: 'attention', reason: 'blocked' });
    expect(parseHookBody({ hook_event_name: 'SessionStart', source: 'startup' })).toEqual({ name: 'SessionStart', idleReminder: false });
  });

  it('ignores the end of one conversation that another follows in the same Claude Code', () => {
    expect(parseHookBody({ hook_event_name: 'SessionEnd', reason: 'clear' })).toMatchObject({ ignore: true });
    expect(parseHookBody({ hook_event_name: 'SessionEnd', reason: 'resume' })).toMatchObject({ ignore: true });
    expect(parseHookBody({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' })).toEqual({ name: 'SessionEnd', idleReminder: false });
  });
});
