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
// - The hooks run in Linux, where the server (listening on Windows' 127.0.0.1) cannot be
//   reached. They run the Windows Node instead, through WSL's interop, which is on Windows.
// - Paths: WSL translates the Windows paths ShellYard hands over (WSLENV's /p flag), so the
//   folder where Windows drives are mounted inside Linux need not be known.

/** The variables a Claude session in WSL needs, and how WSL hands each one over. */
export const WSL_VARIABLES: readonly string[] = [
  'SHELLYARD_SESSION_ID',
  'SHELLYARD_PORT',
  'SHELLYARD_HOOK_TOKEN',
  'SHELLYARD_STATUS_FORWARD_ONLY',
  // Set by WSL in Linux: the hooks tell the server which distribution holds the transcript.
  'WSL_DISTRO_NAME',
  // Set by the shim in Linux, where only the shell can tell: 1 when a session brought back starts
  // a new conversation after all, 0 when the launcher itself continues one (`claude --continue`).
  'SHELLYARD_WSL_FRESH',
  // Paths of Windows files: translated to their place in Linux, and back for the Windows Node.
  'SHELLYARD_WSL_SH/p',
  'SHELLYARD_CLAUDE_SETTINGS/p',
  'SHELLYARD_NODE/p',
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
}

/**
 * The shim: `claude` as a function adding ShellYard's settings, and on the first call its
 * conversation. A second `claude` in the same shell, or one told which conversation to use
 * (`--continue`, `--resume`), gets the settings only: Claude Code refuses an id in use, or
 * an id beside `--resume`; ShellYard then learns the conversation from the hooks. One told to
 * continue a conversation says so through the status line (SHELLYARD_WSL_FRESH=0): its first
 * figures are the totals of earlier runs, which are not to be counted again. That is said for
 * that one run: a `claude` after it (`claude --continue || claude`) starts a conversation of its own.
 */
export function wslShimScript(i: WslShimInput): string {
  const id = shellQuote(i.conversationId);
  const transcript = `"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/${id}.jsonl`;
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
    // The one place Claude Code is started from. "exec claude" in the launcher's line reaches it
    // with SHELLYARD_EXEC set (see shellyard_at): exec runs no function, so it is done here.
    'shellyard_run() {',
    '  if [ -n "${SHELLYARD_EXEC:-}" ]; then unset -f claude "${SHELLYARD_CLAUDE_BIN:-claude}" 2>/dev/null || :; exec "${SHELLYARD_CLAUDE_BIN:-claude}" --settings "$SHELLYARD_CLAUDE_SETTINGS" "$@"; fi',
    '  command "${SHELLYARD_CLAUDE_BIN:-claude}" --settings "$SHELLYARD_CLAUDE_SETTINGS" "$@"',
    '}',
    'shellyard_claude() {',
    '  if [ -n "${SHELLYARD_CLAUDE_STARTED:-}" ]; then shellyard_run "$@"; return; fi',
    '  SHELLYARD_CLAUDE_STARTED=1',
    '  for shellyard_arg in "$@"; do',
    '    case "$shellyard_arg" in',
    '      -c|--continue|-r|--resume|--resume=*|--fork-session) export SHELLYARD_WSL_FRESH=0; shellyard_run "$@"; set -- "$?"; unset SHELLYARD_WSL_FRESH; return "$1" ;;',
    '      --session-id|--session-id=*) shellyard_run "$@"; return ;;',
    '    esac',
    '  done',
    `  ${conversation}`,
    `  shellyard_run${model} "$@"`,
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
