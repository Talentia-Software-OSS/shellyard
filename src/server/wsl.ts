import { basename } from 'node:path';

// Claude Code started inside WSL by a launcher such as `wsl -d Ubuntu --cd ~/x -- bash -lic claude`.
//
// A Claude session started by ShellYard reports through hooks and a status line named in a
// settings file of ShellYard's own (see claude-launch.ts). Inside WSL three things differ:
//
// - The arguments for Claude Code cannot simply go before or after the command line: what
//   follows `--` is run by a shell inside Linux, often as one `-c` string. So the command line
//   is changed as little as possible: the shell first reads a small file of ShellYard's own
//   (the "shim"), which defines `claude` as a function adding ShellYard's arguments. The user's
//   own command then runs as written, aliases and `cd x && claude` included; only a claude
//   started by its path or through `exec`, which no function is run for, is led to the shim's
//   function (see claudeByPath). Everything that needs quoting stays in that file, out of reach
//   of the shells in between.
// - The hooks run in Linux, where the server (listening on Windows' 127.0.0.1) may not be
//   reachable. They run the Windows Node instead, through WSL's interop, which is on Windows;
//   where Linux shares Windows' loopback (mirrored networking), they talk to it with curl, which
//   starts in a fraction of the time (see wslHookScript).
// - A program the launcher's line runs (a script of the user's) is a process of its own, where
//   the shim's function is not defined: it finds ShellYard's own `claude` first on PATH instead
//   (see wslClaudeWrapper).
// - Paths: WSL translates the Windows paths ShellYard hands over (WSLENV's /p flag), so the
//   folder where Windows drives are mounted inside Linux need not be known.

/** The variables a Claude session in WSL needs, and how WSL hands each one over. */
export const WSL_VARIABLES: readonly string[] = [
  'SHELLYARD_SESSION_ID',
  'SHELLYARD_PORT',
  'SHELLYARD_HOOK_TOKEN',
  // Set by WSL in Linux: the hooks tell the server which distribution holds the transcript.
  'WSL_DISTRO_NAME',
  // Set by the shim as Claude Code starts, new each time: the run its hooks and status line name.
  'SHELLYARD_RUN',
  // Set by the shim in Linux, where only the shell can tell: 1 when a session brought back starts
  // a new conversation after all, 0 when the launcher itself continues one (`claude --continue`).
  'SHELLYARD_WSL_FRESH',
  // Set by the shim as Claude Code starts: the folder holding its configuration (CLAUDE_CONFIG_DIR,
  // else the home folder), which the status line names. A path in Linux, handed over as it is.
  'SHELLYARD_CLAUDE_HOME',
  // Set on the user's own status line as it runs, so that a copy of ShellYard's reached through it
  // stops, the Windows Node included.
  'SHELLYARD_STATUSLINE',
  // What the shim asks the server, and the answer only the server holding the hook token gives
  // (see wslHookScript): until it is heard, the hooks do not talk to the port from Linux.
  'SHELLYARD_HOOK_PING',
  'SHELLYARD_HOOK_PROOF',
  // Paths of Windows files: translated to their place in Linux, and back for the Windows Node.
  'SHELLYARD_WSL_SH/p',
  'SHELLYARD_WSL_HOOK/p',
  'SHELLYARD_WSL_STATUS/p',
  'SHELLYARD_WSL_BIN/p',
  'SHELLYARD_CLAUDE_SETTINGS/p',
  'SHELLYARD_NODE/p',
];

/**
 * A shell function printing the path of the program named $1 found on PATH past ShellYard's own
 * `claude`, as the shell would find it; fails when there is none. That `claude` is in ShellYard's
 * folder (SHELLYARD_WSL_BIN), in the copy of it the shim made in Linux (SHELLYARD_WSL_COPY), or,
 * in ShellYard's `claude` itself, wherever that one was started from (shellyard_self). Walked by
 * hand: zsh does not split $PATH into words.
 */
const REAL_FUNCTION = [
  'shellyard_real() {',
  '  shellyard_path_rest=$PATH:',
  '  while [ -n "$shellyard_path_rest" ]; do',
  '    shellyard_path_dir=${shellyard_path_rest%%:*}',
  '    shellyard_path_rest=${shellyard_path_rest#*:}',
  '    for shellyard_path_own in "${SHELLYARD_WSL_BIN:-}" "${SHELLYARD_WSL_COPY:-}" "${shellyard_self:-}"; do',
  '      if [ -n "$shellyard_path_own" ] && [ "$shellyard_path_dir" = "$shellyard_path_own" ]; then continue 2; fi',
  '    done',
  '    if [ -f "${shellyard_path_dir:-.}/$1" ] && [ -x "${shellyard_path_dir:-.}/$1" ]; then printf "%s\\n" "${shellyard_path_dir:-.}/$1"; return 0; fi',
  '  done',
  '  return 1',
  '}',
];

/** wsl.exe options that take a value: what follows them is not the command run inside. */
const VALUED = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type', '--distribution-id']);
/** Shells that understand the shim (a POSIX function read with `.`). */
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'busybox']);
// On a line of its own: a shell puts an alias in place when it reads a line, not when it runs
// it, so what follows is read with the aliases as the shim leaves them.
const SOURCE_SHIM = '. "$SHELLYARD_WSL_SH"\n';

export function isWslCommand(command: string): boolean {
  const name = basename(command.replace(/\\/g, '/')).toLowerCase();
  return name === 'wsl' || name === 'wsl.exe';
}

/**
 * A wsl.exe command line cut in two: wsl's own options, and the command run inside Linux with
 * how it was given. `--` and a bare command go through the user's shell in Linux; `-e`/`--exec`
 * run the program directly.
 */
export function splitWslArgs(args: string[]): { opts: string[]; inner: string[]; form: 'dashdash' | 'exec' | 'bare' | 'none' } {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return { opts: args.slice(0, i), inner: args.slice(i + 1), form: 'dashdash' };
    if (a === '-e' || a === '--exec') return { opts: args.slice(0, i), inner: args.slice(i + 1), form: 'exec' };
    if (VALUED.has(a)) {
      i++;
      continue;
    }
    // `wsl ~` starts in the home folder of Linux: an option of wsl's, not a command. Only as its
    // first word: anywhere else wsl takes `~` for the command.
    if (a === '~' && i === 0) continue;
    if (!a.startsWith('-')) return { opts: args.slice(0, i), inner: args.slice(i), form: 'bare' };
  }
  return { opts: args, inner: [], form: 'none' };
}

const programName = (word: string): string => basename(word.replace(/\\/g, '/'));

/** A program named by its path whose name is claude, written without quoting. */
const CLAUDE_PATH = /^[A-Za-z0-9_.~${}/-]*\/claude$/;
/** The same in quotes, as one word: "$HOME/my tools/claude". */
const QUOTED_CLAUDE_PATH = /^("[^"\\]*\/claude"|'[^']*\/claude')$/;
const PLAIN_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_.~${}/:,@%+-]*$/;
/** Words after which a command still follows. */
const LEADING_WORDS = new Set(['{', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do']);

/**
 * The `-c` string of a shell with the two ways of starting Claude Code that pass by the shim's
 * function led back to it: the program named by its path (`~/.local/bin/claude`,
 * `cd x && ./bin/claude`), which becomes `shellyard_at run <path>` in place, so the path
 * is read where and as it was; and `exec claude`, since exec runs no function, which becomes
 * `shellyard_at exec claude` (the shim does the exec). `command claude` and `env X=1 claude` run
 * no function either, and are led there the same way, the variables kept in front. Only words in the place of a command
 * are touched, and a string holding what this does not read (a command substitution, a here
 * document, a comment, an open quote, a case) is returned as it is.
 */
export function claudeByPath(line: string): string {
  let out = '';
  let command = true;
  // exec, command or env met where a command starts: where it stands, in case claude follows.
  let leadAt = -1;
  let how: 'exec' | 'run' = 'run';
  let viaEnv = false;
  let envWords = '';
  let i = 0;
  while (i < line.length) {
    const c = line[i]!;
    if (c === ' ' || c === '\t') {
      out += c;
      i++;
      continue;
    }
    if ('\n;&|()'.includes(c)) {
      out += c;
      i++;
      // After ")" comes the rest of a command, and after ">&" the place the output goes to.
      command = c !== ')' && !(c === '&' && /[<>]$/.test(out.slice(0, -1)));
      leadAt = -1;
      viaEnv = false;
      continue;
    }
    if (c === '#') return line;
    let j = i;
    let plain = true;
    while (j < line.length && !' \t\n;&|()'.includes(line[j]!)) {
      const d = line[j]!;
      if (d === '`' || (d === '$' && line[j + 1] === '(') || (d === '<' && line[j + 1] === '<')) return line;
      if (d === '\\') {
        plain = false;
        j += 2;
      } else if (d === "'" || d === '"') {
        plain = false;
        let k = j + 1;
        while (k < line.length && line[k] !== d) {
          if (d === '"' && (line[k] === '`' || (line[k] === '$' && line[k + 1] === '('))) return line;
          k += d === '"' && line[k] === '\\' ? 2 : 1;
        }
        if (k >= line.length) return line;
        j = k + 1;
      } else j++;
    }
    const word = line.slice(i, Math.min(j, line.length));
    i = Math.min(j, line.length);
    // The patterns of a case stand where commands do: not read here.
    if (command && word === 'case') return line;
    const quotedPath = QUOTED_CLAUDE_PATH.test(word);
    const over = (): void => {
      command = false;
      leadAt = -1;
      viaEnv = false;
    };
    if (!command) out += word;
    else if (!plain && !quotedPath) {
      out += word;
      over();
    } else if (plain && leadAt < 0 && (word === 'exec' || word === 'command' || word === 'env')) {
      // Kept as written unless claude is what it starts.
      leadAt = out.length;
      how = word === 'exec' ? 'exec' : 'run';
      viaEnv = word === 'env';
      envWords = '';
      out += word;
    } else if (plain && (leadAt < 0 || viaEnv) && PLAIN_ASSIGNMENT.test(word)) {
      if (viaEnv) envWords += `${word} `;
      out += word;
    } else if (plain && leadAt < 0 && LEADING_WORDS.has(word)) out += word;
    else if (quotedPath || CLAUDE_PATH.test(word) || (word === 'claude' && leadAt >= 0)) {
      if (leadAt >= 0) out = out.slice(0, leadAt) + (viaEnv ? envWords : '');
      out += `shellyard_at ${leadAt >= 0 ? how : 'run'} ${word}`;
      over();
    } else {
      out += word;
      over();
    }
  }
  return out;
}

/**
 * The wsl.exe arguments that start Claude Code with the shim read first, or why it cannot be
 * done. Understood: no command (Claude Code is started in the distribution), `claude [args]`,
 * and a POSIX shell given a `-c` string (`bash -lic claude`, `sh -c "cd x && claude"`).
 */
export function wslClaudeArgs(args: string[]): { args: string[] } | { error: string } {
  const { opts, inner, form } = splitWslArgs(args);
  // A login shell reads ~/.profile, where the installers of Claude Code put it on PATH.
  if (inner.every((w) => w === '')) return { args: [...opts, '--exec', 'sh', '-lc', `${SOURCE_SHIM}claude`] };
  const program = programName(inner[0]!);
  if (program === 'claude') {
    // Run directly, with the arguments exactly as given: the shell in Linux that `--` would go
    // through reads the same PATH as this one, which reads no profile either. The program goes
    // in as $0, so that one named by its path (/opt/claude/bin/claude) is the one that runs.
    return { args: [...opts, '--exec', 'sh', '-c', `SHELLYARD_CLAUDE_BIN="$0"; ${SOURCE_SHIM}shellyard_claude "$@"`, ...inner] };
  }
  if (POSIX_SHELLS.has(program)) {
    const at = inner.findIndex((w, i) => i > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
    if (at > 0 && inner[at + 1] !== undefined) {
      const changed = [...inner];
      changed[at + 1] = `${SOURCE_SHIM}${claudeByPath(inner[at + 1]!)}`;
      const lead = form === 'dashdash' ? ['--'] : form === 'exec' ? ['--exec'] : [];
      return { args: [...opts, ...lead, ...changed] };
    }
  }
  return {
    error:
      'ShellYard cannot tell where Claude Code starts in this WSL command. Use a command such as ' +
      '"wsl -d <distribution> --cd <folder> -- bash -lic claude", or make the launcher a shell.',
  };
}

/** The folder Claude Code keeps its configuration in when nothing says otherwise, as it usually is. */
const DEFAULT_CONFIG_DIR = /^(\/home\/[^/]+|\/root)\/\.claude$/;

/**
 * The wsl.exe arguments that continue a conversation held in WSL in its folder (Claude Code is
 * then told which one by the shim). One kept in a configuration folder other than ~/.claude
 * (a CLAUDE_CONFIG_DIR of the user's) is continued with that folder named: the shell checks
 * that it is not the home's own, which only Linux can tell, so the variable is set only when it
 * means something. A command line of the form wslClaudeArgs reads, so that a session brought
 * back after a restart starts the same way.
 */
export function wslResumeArgs(distro: string, cwd: string, configDir?: string): string[] {
  const base = ['-d', distro, '--cd', cwd];
  if (!configDir || DEFAULT_CONFIG_DIR.test(configDir)) return base;
  const q = shellQuote(configDir);
  return [...base, '--exec', 'sh', '-lc', `[ ${q} = "$HOME/.claude" ] || export CLAUDE_CONFIG_DIR=${q}; claude`];
}

/** WSLENV with the names added, keeping what was there (and the flags given to it). */
export function mergeWslenv(existing: string | undefined, names: readonly string[]): string {
  const parts = (existing ?? '').split(':').filter(Boolean);
  const bare = (p: string): string => p.split('/')[0]!;
  const have = new Set(parts.map(bare));
  for (const n of names) if (!have.has(bare(n))) parts.push(n);
  return parts.join(':');
}

/** A value as one word for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface WslShimInput {
  /** The conversation to start, or to continue. */
  conversationId: string;
  /** Continue that conversation: always, if it exists, or never (a new one under that id). */
  resume: 'always' | 'if-present' | 'never';
  model: string | null;
  /**
   * Arguments of ShellYard's own for the first start only, after the launcher's (a schedule's
   * `--permission-mode`): the last of an option given twice is the one Claude Code keeps.
   */
  extra?: string[];
}

/**
 * The shim: `claude` as a function adding ShellYard's settings, and on the first call its
 * conversation. A second `claude` in the same shell, or one told which conversation to use
 * (`--continue`, `--resume`), gets the settings only: Claude Code refuses an id in use, or
 * an id beside `--resume`; ShellYard then learns the conversation from the hooks. One told to
 * continue a conversation says so through the status line (SHELLYARD_WSL_FRESH=0): its first
 * figures are the totals of earlier runs, which are not to be counted again. That is said for
 * that one run: a `claude` after it (`claude --continue || claude`) starts a conversation of its own.
 * Brought back after a restart, a launcher continuing a conversation itself (`claude --continue`)
 * is given the one the session held instead, if Linux still has it: the newest in the folder may
 * be another session's.
 */
export function wslShimScript(i: WslShimInput): string {
  const id = shellQuote(i.conversationId);
  const transcript = `"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/${id}.jsonl`;
  const extra = (i.extra ?? []).map((a) => ` ${shellQuote(a)}`).join('');
  // What starts Claude Code with ShellYard's own arguments, when there are any (see shellyard_extra).
  const runFirst = extra ? 'shellyard_extra' : 'shellyard_run';
  // The launcher's own choice of conversation taken out, word by word (no arrays in sh): -r and
  // --resume take the next word too, unless it is an option (Claude Code's value is optional).
  const told =
    i.resume === 'if-present'
      ? [
          `    if (ls ${transcript}) >/dev/null 2>&1; then`,
          '      shellyard_left=$#',
          '      shellyard_skip=',
          '      shellyard_past=',
          '      while [ "$shellyard_left" -gt 0 ]; do',
          '        shellyard_arg=$1',
          '        shift',
          '        shellyard_left=$((shellyard_left - 1))',
          // Past `--`, the prompt is kept as it is.
          '        if [ -n "$shellyard_past" ]; then set -- "$@" "$shellyard_arg"; continue; fi',
          '        if [ "$shellyard_arg" = -- ]; then shellyard_past=1; set -- "$@" --; continue; fi',
          '        if [ -n "$shellyard_skip" ]; then',
          '          shellyard_skip=',
          '          case "$shellyard_arg" in -*) ;; *) continue ;; esac',
          '        fi',
          '        case "$shellyard_arg" in',
          '          -c|--continue|--resume=*|--fork-session) ;;',
          '          -r|--resume) shellyard_skip=1 ;;',
          '          *) set -- "$@" "$shellyard_arg" ;;',
          '        esac',
          '      done',
          `      set -- --resume ${id} "$@"`,
          '    fi',
        ]
      : [];
  const conversation =
    i.resume === 'always'
      ? `set -- --resume ${id} "$@"`
      : i.resume === 'if-present'
        ? // Brought back after a restart: the transcript is in Linux, so Linux decides.
          // In a subshell: zsh ends the whole function on a pattern that matches nothing.
          // Without one the conversation is new, and the status line says so: its first figures count.
          `if (ls ${transcript}) >/dev/null 2>&1; then unset SHELLYARD_WSL_FRESH; set -- --resume ${id} "$@"; else export SHELLYARD_WSL_FRESH=1; set -- --session-id ${id} "$@"; fi`
        : `set -- --session-id ${id} "$@"`;
  const model = i.model ? ` --model ${shellQuote(i.model)}` : '';
  return [
    '# Written by ShellYard for one session, and removed with it: Claude Code started here',
    '# reports its state to ShellYard. Read by the shell before the launcher\'s own command.',
    '# An alias of that name (an interactive shell reads them from its profile) would be put in',
    '# place of the name below, and the function would not be defined at all.',
    'shellyard_alias=$(alias claude 2>/dev/null) || shellyard_alias=',
    'unalias claude 2>/dev/null || :',
    // ShellYard's own `claude` (see wslClaudeWrapper) first on PATH, once: what the launcher's
    // line runs finds it there, a script of the user's included. Not from ShellYard's folder
    // itself, which is on a Windows drive: the shell looks there first for every command it runs
    // that is not a builtin, and each look into a Windows drive takes a millisecond or more. So
    // the program is copied once into a folder of Linux's own that only the user can write: the
    // user's runtime folder (in memory) when there is one of theirs, else a new folder made by
    // mktemp under /tmp (which never removes it: one small file per session started, until
    // Linux empties /tmp). Where the copy cannot be made, ShellYard's folder goes on PATH as it
    // is. Read again in the same shell or a child of it (ShellYard's `claude` reads it too), the
    // file finds one of the two on PATH already and adds nothing.
    'if [ -n "${SHELLYARD_WSL_BIN:-}" ]; then',
    '  case ":$PATH:" in',
    '    *":$SHELLYARD_WSL_BIN:"*) ;;',
    // A copy gone since (its folder emptied under a long session) leaves ShellYard's folder to it.
    '    *":${SHELLYARD_WSL_COPY:-$SHELLYARD_WSL_BIN}:"*) [ -x "$SHELLYARD_WSL_COPY/claude" ] || { PATH="$SHELLYARD_WSL_BIN:$PATH"; export PATH; } ;;',
    '    *)',
    '      shellyard_copy=',
    '      if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -d "$XDG_RUNTIME_DIR" ] && [ -O "$XDG_RUNTIME_DIR" ] && [ -w "$XDG_RUNTIME_DIR" ]; then',
    '        shellyard_copy=$(mktemp -d "${XDG_RUNTIME_DIR%/}/shellyard.XXXXXX" 2>/dev/null) || shellyard_copy=',
    '      fi',
    '      if [ -z "$shellyard_copy" ]; then shellyard_copy=$(mktemp -d "${TMPDIR:-/tmp}/shellyard.XXXXXX" 2>/dev/null) || shellyard_copy=; fi',
    '      if [ -n "$shellyard_copy" ] && cp "$SHELLYARD_WSL_BIN/claude" "$shellyard_copy/claude" 2>/dev/null && chmod 700 "$shellyard_copy/claude" 2>/dev/null; then',
    '        SHELLYARD_WSL_COPY=$shellyard_copy',
    '        export SHELLYARD_WSL_COPY',
    '        PATH="$shellyard_copy:$PATH"',
    '      else',
    '        if [ -n "$shellyard_copy" ]; then rm -rf "$shellyard_copy"; fi',
    '        unset SHELLYARD_WSL_COPY',
    '        PATH="$SHELLYARD_WSL_BIN:$PATH"',
    '      fi',
    '      export PATH',
    '      unset shellyard_copy ;;',
    '  esac',
    'fi',
    ...REAL_FUNCTION,
    // Whether the server answers on Linux's own loopback (mirrored networking): asked once, and
    // believed only from the server holding the hook token, whose answer the shim was handed.
    // The token itself is never sent to find out (see wslHookScript). A loopback of Linux's own
    // refuses at once; the short limit is for one that drops what it is sent.
    // Asked once per shell: SHELLYARD_LINUX_FWD is inherited. A Linux process that outlives the
    // server (tmux) keeps it, and the bodies of its hooks would then go to whatever holds the
    // port next on a mirrored loopback. Accepted as low impact: a later ShellYard refuses them
    // (the hook token is a new one at every start), and the token they carry opens nothing then.
    'shellyard_ping() {',
    '  [ -z "${SHELLYARD_LINUX_FWD:-}" ] && [ -n "${SHELLYARD_HOOK_PROOF:-}" ] && command -v curl >/dev/null 2>&1 || return 0',
    `  shellyard_heard=$(curl -q -s --noproxy '*' --connect-timeout 0.3 --max-time 1 "http://127.0.0.1:$SHELLYARD_PORT/api/hook-ping/$SHELLYARD_HOOK_PING" 2>/dev/null) || shellyard_heard=`,
    '  if [ "$shellyard_heard" = "$SHELLYARD_HOOK_PROOF" ]; then SHELLYARD_LINUX_FWD=1; export SHELLYARD_LINUX_FWD; fi',
    '  unset shellyard_heard',
    '}',
    // The one place Claude Code is started from. "exec claude" in the launcher's line reaches it
    // with SHELLYARD_EXEC set (see shellyard_at): exec runs no function, so it is done here.
    // A program named without a folder is looked for past ShellYard's own `claude`, which would
    // add the settings a second time. What starts here is marked (SHELLYARD_IN_CLAUDE), so that a
    // program of the user's named claude that starts the real one through PATH passes through
    // ShellYard's untouched. The folder of Claude Code's configuration is said for the status
    // line (SHELLYARD_CLAUDE_HOME): the account it uses is read from there.
    'shellyard_run() {',
    '  shellyard_prog=${SHELLYARD_CLAUDE_BIN:-claude}',
    '  case "$shellyard_prog" in',
    '    */*) ;;',
    '    *) if [ -n "${SHELLYARD_WSL_BIN:-}" ]; then shellyard_prog=$(shellyard_real "$shellyard_prog") || shellyard_prog=${SHELLYARD_CLAUDE_BIN:-claude}; fi ;;',
    '  esac',
    '  shellyard_ping',
    // This start of Claude Code, named in its reports: one that ended in the same shell is told
    // apart by it, whatever conversation either holds. Read by the shell itself, no program run.
    '  { read -r SHELLYARD_RUN </proc/sys/kernel/random/uuid; } 2>/dev/null || SHELLYARD_RUN=',
    '  [ -n "$SHELLYARD_RUN" ] || SHELLYARD_RUN="$$.$(date +%s%N 2>/dev/null)"',
    '  export SHELLYARD_RUN',
    // A relative CLAUDE_CONFIG_DIR (./cfg) is taken from the folder Claude Code starts in, which is
    // this one: the status line names the whole path, as the server refuses a relative one.
    '  SHELLYARD_CLAUDE_HOME="${CLAUDE_CONFIG_DIR:-$HOME}"',
    '  case "$SHELLYARD_CLAUDE_HOME" in /*) ;; *) SHELLYARD_CLAUDE_HOME="$PWD/${SHELLYARD_CLAUDE_HOME#./}" ;; esac',
    '  export SHELLYARD_CLAUDE_HOME',
    '  if [ -n "${SHELLYARD_EXEC:-}" ]; then unset -f claude "$shellyard_prog" 2>/dev/null || :; exec env SHELLYARD_IN_CLAUDE=1 "$shellyard_prog" --settings "$SHELLYARD_CLAUDE_SETTINGS" "$@"; fi',
    '  command env SHELLYARD_IN_CLAUDE=1 "$shellyard_prog" --settings "$SHELLYARD_CLAUDE_SETTINGS" "$@"',
    '}',
    // The first start of Claude Code in the session takes its conversation. Kept in the shell,
    // and in ShellYard's folder where there is one, shared with the `claude` on PATH: a program
    // the launcher's line runs may start it too.
    'shellyard_first() {',
    '  [ -z "${SHELLYARD_CLAUDE_STARTED:-}" ] || return 1',
    '  SHELLYARD_CLAUDE_STARTED=1',
    '  if [ -n "${SHELLYARD_WSL_BIN:-}" ] && [ -d "$SHELLYARD_WSL_BIN" ]; then mkdir "$SHELLYARD_WSL_BIN/started" 2>/dev/null || return 1; fi',
    '}',
    // ShellYard's own arguments (extra) go to the first start only: a later claude in the shell
    // is the user's own. They go after the launcher's options, so that they win, but before a
    // `--` of the launcher's: what follows it is the prompt, where they would be read as words of
    // it. The arguments are taken round one by one (no arrays in sh), each kept as one word.
    ...(extra
      ? [
          'shellyard_extra() {',
          '  shellyard_extra_left=$#',
          '  shellyard_extra_put=',
          '  while [ "$shellyard_extra_left" -gt 0 ]; do',
          '    shellyard_arg=$1',
          '    shift',
          '    shellyard_extra_left=$((shellyard_extra_left - 1))',
          '    if [ -z "$shellyard_extra_put" ] && [ "$shellyard_arg" = -- ]; then',
          '      shellyard_extra_put=1',
          `      set -- "$@"${extra} --`,
          '    else',
          '      set -- "$@" "$shellyard_arg"',
          '    fi',
          '  done',
          `  if [ -z "$shellyard_extra_put" ]; then set -- "$@"${extra}; fi`,
          '  unset shellyard_extra_left shellyard_extra_put',
          '  shellyard_run "$@"',
          '}',
        ]
      : []),
    'shellyard_claude() {',
    '  if ! shellyard_first; then shellyard_run "$@"; return; fi',
    '  shellyard_told=',
    '  for shellyard_arg in "$@"; do',
    '    case "$shellyard_arg" in',
    // Past `--` come words of the prompt, not options.
    '      --) break ;;',
    '      -c|--continue|-r|--resume|--resume=*|--fork-session) shellyard_told=1; break ;;',
    `      --session-id|--session-id=*) ${runFirst} "$@"; return ;;`,
    '    esac',
    '  done',
    '  if [ -n "$shellyard_told" ]; then',
    ...told,
    `    export SHELLYARD_WSL_FRESH=0; ${runFirst} "$@"; set -- "$?"; unset SHELLYARD_WSL_FRESH shellyard_told; return "$1"`,
    '  fi',
    `  ${conversation}`,
    `  ${runFirst}${model} "$@"`,
    '}',
    // The name the user types. The launcher's line is led to the name above where it starts the
    // program by its path or through exec: no alias of the user's applies to those.
    'claude() { shellyard_claude "$@"; }',
    // Where the launcher's line led a claude started by its path, or through exec (see
    // claudeByPath). The program counts for that one start, set and put back by hand: a shell
    // may keep what is assigned in front of a function (bash as sh does).
    'shellyard_at() {',
    '  shellyard_was=${SHELLYARD_CLAUDE_BIN:-}',
    '  if [ "$1" = exec ]; then SHELLYARD_EXEC=1; fi',
    '  SHELLYARD_CLAUDE_BIN=$2',
    '  shift 2',
    '  shellyard_claude "$@"',
    '  set -- "$?"',
    '  SHELLYARD_CLAUDE_BIN=$shellyard_was',
    '  unset SHELLYARD_EXEC shellyard_was',
    '  return "$1"',
    '}',
    // The launcher's own line stands on a line after the one reading this file, so a shell that
    // reads a `-c` string line by line (bash, dash) reads it with the aliases as left here; one
    // that reads the string whole has put the alias in place already. Either way the alias is
    // put back, so one adding options (claude --x) reaches the function, options included,
    // there and on later lines. One naming the program by its path
    // (alias claude=~/.claude/local/claude) would run it directly: that program, its path read
    // as the shell would read it, is the one the function runs, the alias keeps only its
    // options, and, where the shell allows a function of that name (bash, zsh), the path leads
    // to the function too. A path that is no program leaves the alias as it was.
    'if [ -n "$shellyard_alias" ]; then',
    `  eval "shellyard_alias=\${shellyard_alias#*=}"`,
    // Variables set in front of the program (FOO=1 /opt/claude/bin/claude) stay in front.
    '  shellyard_lead=',
    '  shellyard_rest=$shellyard_alias',
    '  while :; do',
    `    shellyard_word=\${shellyard_rest%%[[:space:]]*}`,
    '    case "$shellyard_word" in',
    '      [A-Za-z_]*=*)',
    '        [ "$shellyard_word" != "$shellyard_rest" ] || break',
    '        shellyard_lead="$shellyard_lead$shellyard_word "',
    `        shellyard_rest=\${shellyard_rest#"$shellyard_word"}`,
    `        shellyard_rest=\${shellyard_rest#"\${shellyard_rest%%[![:space:]]*}"} ;;`,
    '      *) break ;;',
    '    esac',
    '  done',
    '  shellyard_bin=',
    '  case "$shellyard_word" in',
    '    */*) shellyard_bin=$(eval "printf %s $shellyard_word" 2>/dev/null) || shellyard_bin= ;;',
    '  esac',
    '  if [ -n "$shellyard_bin" ] && [ -x "$shellyard_bin" ] && [ ! -d "$shellyard_bin" ]; then',
    `    : "\${SHELLYARD_CLAUDE_BIN:=$shellyard_bin}"`,
    '    case "$shellyard_bin" in',
    '      *[!A-Za-z0-9_./-]*) ;;',
    `      *) if (eval "$shellyard_bin() { :; }") 2>/dev/null; then eval "$shellyard_bin() { shellyard_claude \\"\\$@\\"; }"; fi ;;`,
    '    esac',
    `    shellyard_alias="\${shellyard_lead}claude\${shellyard_rest#"$shellyard_word"}"`,
    '  fi',
    `  [ "$shellyard_alias" = claude ] || alias claude="$shellyard_alias"`,
    'fi',
    'unset shellyard_alias shellyard_word shellyard_bin shellyard_lead shellyard_rest',
    '',
  ].join('\n');
}

/**
 * ShellYard's own `claude`, first on PATH in the session (in SHELLYARD_WSL_BIN, a folder of the
 * server's, removed with the session): a program the launcher's line runs, which knows nothing
 * of the shim's function, starts Claude Code through it the same way, the first start taking the
 * conversation. Claude Code's own children (CLAUDECODE), and a claude started by the shim itself
 * or by a program of the user's that it started (SHELLYARD_IN_CLAUDE), get the program as it
 * is. Where the folder cannot hold a program (a Windows drive mounted without it), PATH goes on
 * to the real one, as before.
 */
export function wslClaudeWrapper(): string {
  return [
    '#!/bin/sh',
    '# Written by ShellYard for one session, and removed with it: see the shim ($SHELLYARD_WSL_SH).',
    // The folder this was started from, as PATH named it: never the one to run. That may be
    // ShellYard's folder or the shim's copy of it in Linux; nothing else is looked for beside it
    // (the first start is marked in ShellYard's folder, SHELLYARD_WSL_BIN, wherever this runs).
    'shellyard_self=${0%/*}',
    ...REAL_FUNCTION,
    'if [ -z "${CLAUDECODE:-}${SHELLYARD_IN_CLAUDE:-}" ] && [ -r "${SHELLYARD_WSL_SH:-}" ] && [ -n "${SHELLYARD_CLAUDE_SETTINGS:-}" ]; then',
    '  . "$SHELLYARD_WSL_SH"',
    '  if SHELLYARD_CLAUDE_BIN=$(shellyard_real claude); then',
    '    SHELLYARD_EXEC=1',
    '    shellyard_claude "$@"',
    '  fi',
    'elif shellyard_prog=$(shellyard_real claude); then',
    '  exec "$shellyard_prog" "$@"',
    'fi',
    'echo "claude: not found" >&2',
    'exit 127',
    '',
  ].join('\n');
}

export interface WslHookInput {
  /** The Windows path of hook.js, run by the Windows Node when curl cannot be used. */
  hookScript: string;
  /** Where the server takes the session's hook events. */
  url: string;
}

/**
 * Run by Claude Code in Linux for each hook event whose answer it does not read (all but
 * PermissionRequest, whose decision hook.js prints). Where the shim heard the server on Linux's
 * own loopback (SHELLYARD_LINUX_FWD), the event goes with curl, as hook.js would send it:
 * starting the Windows Node through interop takes a tenth of a second or more, for every event.
 * The token goes in through a here-document, not on the command line, where any user of Linux
 * could read it; curl reads no configuration of the user's (-q) and goes through no proxy.
 * Exit 0 whatever happens, as hook.js does: a failed report is not Claude Code's problem.
 */
export function wslHookScript(i: WslHookInput): string {
  return [
    '# Written by ShellYard for one session, and removed with it.',
    'if [ -n "${SHELLYARD_LINUX_FWD:-}" ] && command -v curl >/dev/null 2>&1; then',
    `  curl -q -s -o /dev/null --noproxy '*' --max-time 2 -K /dev/fd/3 -H 'content-type: application/json' -H "x-shellyard-wsl-distro: \${WSL_DISTRO_NAME:-}" -H "x-shellyard-run: \${SHELLYARD_RUN:-}" --data-binary @- ${shellQuote(i.url)} 3<<SHELLYARD_END >/dev/null 2>&1`,
    'header = "x-shellyard-hook-token: ${SHELLYARD_HOOK_TOKEN:-}"',
    'SHELLYARD_END',
    '  exit 0',
    'fi',
    `exec "$SHELLYARD_NODE" ${shellQuote(i.hookScript)}`,
    '',
  ].join('\n');
}

/**
 * Run by Claude Code in Linux as the status line. statusline.js, run by the Windows Node, forwards
 * the payload and answers with the status-line command of the user's Claude settings in Linux,
 * which it is handed in front of the payload (a NUL between: neither JSON can hold one). That
 * command is run here, in Linux, as Claude Code would: by /bin/sh, the payload on its
 * input, marked so that a copy of this reached through it stops, given up on after 3 seconds,
 * and its output printed only when it succeeds. The payload is kept in a variable: JSON holds no
 * NUL, and the trailing newlines a variable loses mean nothing to it.
 */
export function wslStatusScript(statusScript: string): string {
  return [
    '# Written by ShellYard for one session, and removed with it.',
    '[ -z "${SHELLYARD_STATUSLINE:-}" ] || exit 0',
    'shellyard_input=$(cat)',
    `shellyard_cmd=$({ cat "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" 2>/dev/null; printf '\\0'; printf '%s' "$shellyard_input"; } | "$SHELLYARD_NODE" ${shellQuote(statusScript)} --wsl 2>/dev/null)`,
    '[ -n "$shellyard_cmd" ] || exit 0',
    'SHELLYARD_STATUSLINE=1',
    'export SHELLYARD_STATUSLINE',
    // timeout ends the whole group the command started, not only its shell.
    'shellyard_line() {',
    '  if command -v timeout >/dev/null 2>&1; then timeout 3 "$@"; else "$@"; fi',
    '}',
    // Through /bin/sh, as Claude Code itself runs a status line in Linux (a command run with a
    // shell, which is /bin/sh there): the command the user wrote works there already. Not the
    // login shell ($SHELL), which may not be a POSIX shell at all (fish, nushell, tcsh), and not
    // bash, which would change what works under dash, Ubuntu's /bin/sh: its echo, for one, turns
    // "\\033[32m" into a colour where bash prints it as written.
    `if shellyard_out=$(printf '%s' "$shellyard_input" | shellyard_line /bin/sh -c "$shellyard_cmd" 2>/dev/null); then printf '%s' "$shellyard_out"; fi`,
    'exit 0',
    '',
  ].join('\n');
}
