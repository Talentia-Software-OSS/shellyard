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
//   own command then runs unchanged, aliases and `cd x && claude` included. Everything that
//   needs quoting stays in that file, out of reach of the shells in between.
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
  // Paths of Windows files: translated to their place in Linux, and back for the Windows Node.
  'SHELLYARD_WSL_SH/p',
  'SHELLYARD_CLAUDE_SETTINGS/p',
  'SHELLYARD_NODE/p',
];

/** wsl.exe options that take a value: what follows them is not the command run inside. */
const VALUED = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type', '--distribution-id']);
/** Shells that understand the shim (a POSIX function read with `.`). */
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'busybox']);
const SOURCE_SHIM = '. "$SHELLYARD_WSL_SH"; ';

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
    if (!a.startsWith('-')) return { opts: args.slice(0, i), inner: args.slice(i), form: 'bare' };
  }
  return { opts: args, inner: [], form: 'none' };
}

const programName = (word: string): string => basename(word.replace(/\\/g, '/'));

/**
 * The wsl.exe arguments that start Claude Code with the shim read first, or why it cannot be
 * done. Understood: no command (Claude Code is started in the distribution), `claude [args]`,
 * and a POSIX shell given a `-c` string (`bash -lic claude`, `sh -c "cd x && claude"`).
 */
export function wslClaudeArgs(args: string[]): { args: string[] } | { error: string } {
  const { opts, inner, form } = splitWslArgs(args);
  // A login shell reads ~/.profile, where the installers of Claude Code put it on PATH.
  if (inner.length === 0 || (inner.length > 0 && inner.every((w) => w === ''))) return { args: [...opts, '--exec', 'sh', '-lc', `${SOURCE_SHIM}claude`] };
  const program = programName(inner[0]!);
  if (program === 'claude') {
    // Run directly, with the arguments exactly as given: the shell in Linux that `--` would go
    // through reads the same PATH as this one, which reads no profile either. The program goes
    // in as $0, so that one named by its path (/opt/claude/bin/claude) is the one that runs.
    return { args: [...opts, '--exec', 'sh', '-c', `SHELLYARD_CLAUDE_BIN="$0"; ${SOURCE_SHIM}claude "$@"`, inner[0]!, ...inner.slice(1)] };
  }
  if (POSIX_SHELLS.has(program)) {
    const at = inner.findIndex((w, i) => i > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
    if (at > 0 && inner[at + 1] !== undefined) {
      const changed = [...inner];
      changed[at + 1] = `${SOURCE_SHIM}${inner[at + 1]}`;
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
 * an id beside `--resume`; ShellYard then learns the conversation from the hooks.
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
          `if (ls ${transcript}) >/dev/null 2>&1; then set -- --resume ${id} "$@"; else set -- --session-id ${id} "$@"; fi`
        : `set -- --session-id ${id} "$@"`;
  const model = i.model ? ` --model ${shellQuote(i.model)}` : '';
  return [
    '# Written by ShellYard for one session, and removed with it: Claude Code started here',
    '# reports its state to ShellYard. Read by the shell before the launcher\'s own command.',
    '# An alias of that name (an interactive shell reads them from its profile) would be put in',
    '# place of the name below, and the function would not be defined at all.',
    'shellyard_alias=$(alias claude 2>/dev/null) || shellyard_alias=',
    'unalias claude 2>/dev/null || :',
    'claude() {',
    '  if [ -n "${SHELLYARD_CLAUDE_STARTED:-}" ]; then command "${SHELLYARD_CLAUDE_BIN:-claude}" --settings "$SHELLYARD_CLAUDE_SETTINGS" "$@"; return; fi',
    '  SHELLYARD_CLAUDE_STARTED=1',
    '  for shellyard_arg in "$@"; do',
    '    case "$shellyard_arg" in',
    '      -c|--continue|-r|--resume|--resume=*|--session-id|--session-id=*|--fork-session) command "${SHELLYARD_CLAUDE_BIN:-claude}" --settings "$SHELLYARD_CLAUDE_SETTINGS" "$@"; return ;;',
    '    esac',
    '  done',
    `  ${conversation}`,
    `  command "\${SHELLYARD_CLAUDE_BIN:-claude}" --settings "$SHELLYARD_CLAUDE_SETTINGS"${model} "$@"`,
    '}',
    // The launcher's own line was read before this file: there the alias is in place already.
    // One adding options (claude --x) still reaches the function, options included. One naming
    // the program by its path (alias claude=/opt/claude/bin/claude) would run it directly, so
    // that program is the one the function runs, and, where the shell allows a function of that
    // name (bash, zsh), the path leads to the function too.
    'if [ -n "$shellyard_alias" ]; then',
    `  eval "shellyard_alias=\${shellyard_alias#*=}"`,
    `  shellyard_alias=\${shellyard_alias%%[[:space:]]*}`,
    '  case "$shellyard_alias" in',
    '    *=*) ;;',
    '    */*)',
    `      : "\${SHELLYARD_CLAUDE_BIN:=$shellyard_alias}"`,
    `      if (eval "$shellyard_alias() { :; }") 2>/dev/null; then eval "$shellyard_alias() { claude \\"\\$@\\"; }"; fi ;;`,
    '  esac',
    'fi',
    'unset shellyard_alias',
    '',
  ].join('\n');
}
