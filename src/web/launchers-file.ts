import type { LaunchersDocument } from '../shared/types.js';

/** The name an export is saved under, with the local date: shellyard-launchers-2026-12-04.json. */
export function launchersFileName(now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `shellyard-launchers-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`;
}

/**
 * What the page can tell about a file before sending it: how many launchers it holds and how
 * many of them are already here. Only to word the question; the server checks the file itself.
 * Null for what is not a launchers file at all.
 */
export function previewLaunchers(doc: unknown, saved: string[]): { total: number; existing: number } | null {
  if (typeof doc !== 'object' || doc === null) return null;
  const d = doc as Partial<Record<keyof LaunchersDocument, unknown>>;
  if (d.app !== 'shellyard' || d.kind !== 'launchers' || !Array.isArray(d.launchers)) return null;
  const ids = new Set<string>();
  for (const l of d.launchers) {
    const id = typeof l === 'object' && l !== null ? (l as { id?: unknown }).id : undefined;
    if (typeof id === 'string' && id) ids.add(id);
  }
  // Built-in launchers are here on every machine, changed or not (see importLaunchers).
  return { total: ids.size, existing: [...ids].filter((id) => saved.includes(id) || id.startsWith('builtin-')).length };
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
