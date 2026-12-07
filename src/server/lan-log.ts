import { appendFileSync, chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { LanLogEntry } from '../shared/types.js';

// What was done through phone access, and by which device: pairing, approvals, connections, and
// every change a phone asked for. Kept in lan-log.jsonl (one entry per line), so it outlives a
// restart; the newest entries are shown under Phone access.

/** Past this size the file is rewritten with its newest entries only. */
const MAX_BYTES = 512 * 1024;
const KEEP = 500;

export class LanLog {
  private entries: LanLogEntry[] = [];
  private readonly listeners: Array<() => void> = [];

  constructor(private readonly o: { file: string | null; now: () => number }) {
    if (!o.file) return;
    try {
      this.entries = readFileSync(o.file, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as LanLogEntry)
        .filter((e) => typeof e?.at === 'number' && typeof e.action === 'string')
        .slice(-KEEP);
    } catch {
      this.entries = [];
    }
  }

  add(entry: Omit<LanLogEntry, 'at'>): void {
    const e: LanLogEntry = { at: this.o.now(), ...entry };
    this.entries.push(e);
    if (this.entries.length > KEEP) this.entries.splice(0, this.entries.length - KEEP);
    this.write(e);
    for (const cb of this.listeners) cb();
  }

  /** The newest entries, newest first. */
  recent(n = 100): LanLogEntry[] {
    return this.entries.slice(-n).reverse();
  }

  onChange(cb: () => void): void {
    this.listeners.push(cb);
  }

  private write(e: LanLogEntry): void {
    const file = this.o.file;
    if (!file) return;
    try {
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {
        // Not there yet.
      }
      if (size > MAX_BYTES) writeFileSync(file, this.entries.map((x) => JSON.stringify(x)).join('\n') + '\n', { mode: 0o600 });
      else appendFileSync(file, JSON.stringify(e) + '\n', { mode: 0o600 });
      try {
        chmodSync(file, 0o600);
      } catch {
        // Not supported on every file system.
      }
    } catch {
      // The log is a record, never a reason for an action to fail.
    }
  }
}
