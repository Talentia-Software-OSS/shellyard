import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileState, ModelTotals, UsageFile, UsageFileSource, UsageStore } from './usage.js';

// Reads the files in which AI tools keep what they spent, for every provider that has a file
// source. Files grow to many megabytes, so each is read once and then only where it has grown,
// a bounded amount at a time, in complete lines; a line still being written waits for the
// next pass. What the lines mean is up to each provider's source: this file knows no format.

/** Files not written for longer than the longest period shown are not worth reading. */
const MAX_AGE_MS = 31 * 24 * 3600 * 1000;
/** A single line can be longer than one step; the read grows up to this to get past it. */
const MAX_READ_BYTES = 64 * 1024 * 1024;

export function emptyFileState(): FileState {
  return { offset: 0, lastAt: 0, models: Object.create(null) as Record<string, ModelTotals> };
}

/** Reads part of a file without blocking: opening a file can take a while on some systems. */
async function readBytes(file: string, start: number, length: number): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Every file under `root`, down to `depth` folders, whose name `idOf` accepts: it returns the
 * conversation the file holds, null when unknown, or undefined to leave the file out. A
 * helper for sources whose tool keeps one file per conversation in a tree of folders.
 */
export async function listFiles(root: string, depth: number, idOf: (name: string) => string | null | undefined): Promise<UsageFile[]> {
  const found: UsageFile[] = [];
  const walk = async (dir: string, left: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // the tool never ran here, or the folder cannot be read
    }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (left > 0) await walk(path, left - 1);
        continue;
      }
      if (!e.isFile()) continue;
      const id = idOf(e.name);
      if (id === undefined) continue;
      try {
        const s = await stat(path);
        found.push({ file: path, id, size: s.size, mtimeMs: s.mtimeMs });
      } catch {
        // gone between listing and reading
      }
    }
  };
  await walk(root, depth);
  return found;
}

interface Pending extends UsageFile {
  source: UsageFileSource;
}

export interface UsageScannerDeps {
  sources: readonly UsageFileSource[];
  usage: UsageStore;
  now: () => number;
  /** The story of the session in which a conversation is open here, if it is. */
  storyOf: (conversationId: string) => { storyId: string | null; storyName: string | null };
}

export class UsageScanner {
  private queue: Pending[] = [];

  constructor(private readonly deps: UsageScannerDeps) {}

  /** Finds the files that have something unread, of every source, most recently written first. */
  private async refill(): Promise<void> {
    const oldest = this.deps.now() - MAX_AGE_MS;
    const found: Pending[] = [];
    for (const source of this.deps.sources) {
      let files: UsageFile[];
      try {
        files = await source.list();
      } catch {
        continue; // one tool's folder going wrong must not stop the others being read
      }
      for (const f of files) {
        if (f.mtimeMs >= oldest && f.size !== (this.deps.usage.fileState(f.file)?.offset ?? 0)) found.push({ ...f, source });
      }
    }
    this.queue = found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  /**
   * Reads up to about `budget` bytes of unread files. Returns whether more is waiting, so that
   * the caller can come back soon instead of at its idle pace.
   */
  async tick(budget: number): Promise<boolean> {
    if (this.queue.length === 0) await this.refill();
    let left = budget;
    while (left > 0 && this.queue.length > 0) {
      const t = this.queue[0]!;
      const used = await this.readSome(t, left);
      if (used === 0 || (this.deps.usage.fileState(t.file)?.offset ?? 0) >= t.size) this.queue.shift();
      if (used === 0) continue;
      left -= used;
    }
    return this.queue.length > 0;
  }

  /** Reads the next complete lines of one file. Returns the bytes consumed. */
  private async readSome(t: Pending, budget: number): Promise<number> {
    const { usage } = this.deps;
    let state = usage.fileState(t.file) ?? emptyFileState();
    // Shorter than what was already read: the file was replaced. Its totals start again.
    if (t.size < state.offset) state = emptyFileState();
    if (t.size <= state.offset) return 0;

    let want = Math.min(Math.max(budget, 64 * 1024), t.size - state.offset);
    let chunk: Buffer;
    let lastNewline: number;
    try {
      for (;;) {
        chunk = await readBytes(t.file, state.offset, want);
        lastNewline = chunk.lastIndexOf(0x0a);
        const more = state.offset + chunk.length < t.size;
        // One line longer than the step: read further until it ends, within reason.
        if (lastNewline >= 0 || !more || want >= MAX_READ_BYTES) break;
        want = Math.min(want * 4, MAX_READ_BYTES, t.size - state.offset);
      }
    } catch {
      return 0; // deleted or locked; it is looked at again at the next listing
    }
    // A last line with no end yet is still being written: leave it for next time.
    if (lastNewline < 0) return 0;

    const complete = chunk.subarray(0, lastNewline + 1);
    let scanned;
    try {
      scanned = t.source.scan(complete.toString('utf8'), state, t.mtimeMs);
    } catch {
      // A source must skip what it does not understand; if one throws anyway, the lines are
      // passed over rather than read again and again.
      scanned = { state, amounts: [] };
    }
    const story = t.id ? this.deps.storyOf(t.id) : { storyId: null, storyName: null };
    usage.applyScan(
      t.source.provider,
      t.file,
      { ...scanned.state, offset: state.offset + complete.length },
      scanned.amounts,
      story,
      t.id,
      scanned.spans ?? [],
      scanned.limits ?? null,
    );
    return complete.length;
  }
}
