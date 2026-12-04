/**
 * Splits a command line typed by the user into the program and its arguments, on spaces.
 * Double quotes keep spaces inside one argument: "C:\Program Files\x.exe" -a stays two parts.
 */
export function splitCommandLine(line: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let started = false;
  for (const ch of line.trim()) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
    } else if (/\s/.test(ch) && !quoted) {
      if (started) parts.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (started) parts.push(current);
  return parts;
}

/** The command line splitCommandLine reads back as these parts: a part with spaces in quotes. */
export function joinCommandLine(parts: readonly string[]): string {
  return parts.map((p) => (p === '' || /\s/.test(p) ? `"${p}"` : p)).join(' ');
}

/**
 * Whether a launcher runs Claude Code inside WSL (`wsl … -- bash -lic claude`): ShellYard follows
 * it only once its type is Claude Code, and the launcher's dialog offers to set it.
 */
export function looksLikeWslClaude(command: string, args: readonly string[]): boolean {
  const name = command.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
  if (name !== 'wsl' && name !== 'wsl.exe') return false;
  // `claude` as a word of its own, whatever ends the command: `claude; exec bash`, `(claude)`.
  return args.some((a) => /(^|[\s;&|(/])claude($|[\s;&|)])/.test(a));
}
