import type { LaunchersDocument, Profile } from '../shared/types.js';

/** The name an export is saved under, with the local date: shellyard-launchers-2026-12-04.json. */
export function launchersFileName(now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `shellyard-launchers-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`;
}

/** A launcher here that a file would make run something else, as the dialog shows it. */
export interface LauncherChange {
  name: string;
  before: string;
  after: string;
}

type Runs = { kind?: unknown; command?: unknown; args?: unknown; cwd?: unknown };

/**
 * What a launcher runs, written out: the command line, and the folder when it sets one. Read as
 * the server reads a launcher (config.ts toProfile): arguments that are not all text count as
 * none, a missing kind as a shell.
 */
function commandLine(l: Runs): string {
  const args = Array.isArray(l.args) && l.args.every((a) => typeof a === 'string') ? (l.args as string[]) : [];
  const line = [typeof l.command === 'string' ? l.command : '', ...args.map((a) => (/[\s"']/.test(a) || a === '' ? JSON.stringify(a) : a))].join(' ').trim();
  return typeof l.cwd === 'string' && l.cwd ? `${line}  (in ${l.cwd})` : line;
}

/**
 * What the page can tell about a file before sending it: how many launchers it holds, how many
 * of them are already here, and which of those here it would make run another command when
 * replacing (built-in ones never: see importLaunchers). Only to word the question; the server
 * checks the file itself. Null for what is not a launchers file at all.
 */
export function previewLaunchers(
  doc: unknown,
  saved: string[],
  profiles: Array<Pick<Profile, 'id' | 'name' | 'kind' | 'command' | 'args' | 'cwd'>> = [],
): { total: number; existing: number; changed: LauncherChange[] } | null {
  if (typeof doc !== 'object' || doc === null) return null;
  const d = doc as Partial<Record<keyof LaunchersDocument, unknown>>;
  if (d.app !== 'shellyard' || d.kind !== 'launchers' || !Array.isArray(d.launchers)) return null;
  const ids = new Set<string>();
  const changed: LauncherChange[] = [];
  for (const l of d.launchers) {
    if (typeof l !== 'object' || l === null) continue;
    const id = (l as { id?: unknown }).id;
    if (typeof id !== 'string' || !id || ids.has(id)) continue;
    ids.add(id);
    const here = !id.startsWith('builtin-') && saved.includes(id) ? profiles.find((p) => p.id === id) : undefined;
    if (!here) continue;
    const theirs = l as Runs & { name?: unknown };
    // What the server would refuse as a launcher replaces nothing.
    if (typeof theirs.command !== 'string' || !theirs.command.trim() || typeof theirs.name !== 'string' || !theirs.name.trim()) continue;
    const kind = typeof theirs.kind === 'string' ? theirs.kind : 'shell';
    const before = commandLine(here);
    const after = commandLine(theirs);
    if (before !== after || kind !== here.kind) changed.push({ name: here.name, before, after });
  }
  // Built-in launchers are here on every machine, changed or not (see importLaunchers).
  return { total: ids.size, existing: [...ids].filter((id) => saved.includes(id) || id.startsWith('builtin-')).length, changed };
}

/**
 * Saves a document as a file through a link to it. In the desktop app this is a download like
 * any other (Electron asks where to save it); the link is to a blob of this page, so the
 * navigation guards of the app leave it alone.
 */
export function downloadJson(doc: unknown, fileName: string): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Freed a little later rather than at once: some browsers start reading the blob only after the click.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
