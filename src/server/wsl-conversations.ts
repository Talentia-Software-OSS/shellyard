import { execFile } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Conversation } from '../shared/types.js';
import { findConversationAsync, isConversationId, listConversationsAsync } from './conversations.js';
import { parseWslList, systemProgram } from './shells.js';

// The conversations of Claude Code run inside WSL. Their transcripts are in Linux, in the home of
// the user there (~/.claude/projects), which Windows reaches as \\wsl$\<distro>\….
//
// Where that is gets learned from the sessions themselves: every hook of a Claude session names
// its transcript. The folders learned are kept, so that the list works after a restart. Only the
// distributions running at the time are read: touching a stopped one would start it, and the
// Conversations view must not boot a Linux machine to show a list.

interface Known {
  distro: string;
  /** The projects folder inside Linux, e.g. /home/u/.claude/projects. */
  dir: string;
}

const RUNNING_FRESH_MS = 10_000;
/**
 * How long the list waits for the folder of one distribution. Its share may stop answering, and
 * a read of it then never ends: the list goes on with what that folder showed last.
 */
export const LIST_TIMEOUT_MS = 3_000;
// Not starting with a dot: "." and ".." would name another folder of \\wsl$ than a distribution's.
export const DISTRO = /^(?!\.)[\w.-]{1,64}$/;

/** The projects folder holding a transcript Claude Code named in Linux, or null. */
export function projectsDirOf(transcriptPath: string): string | null {
  if (!transcriptPath.startsWith('/') || transcriptPath.includes('\0')) return null;
  const at = transcriptPath.lastIndexOf('/projects/');
  return at > 0 ? transcriptPath.slice(0, at + '/projects'.length) : null;
}

/** The folder of Claude Code's configuration a projects folder is in: /home/u/.claude for /home/u/.claude/projects. */
export function configDirOf(projectsDir: string): string {
  return projectsDir.slice(0, -'/projects'.length);
}

/**
 * A Linux folder of a distribution, as Windows reaches it. By the share's first name, wsl$: every
 * WSL serves it, while the WSL that comes with Windows 10 does not know the newer wsl.localhost.
 */
export function uncPath(distro: string, linuxDir: string): string {
  return `\\\\wsl$\\${distro}${linuxDir.replace(/\//g, '\\')}`;
}

/** The distributions running now (`wsl --list --running`); empty when WSL cannot be asked. */
export function runningDistros(): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(systemProgram('wsl.exe'), ['--list', '--running', '--quiet'], { timeout: 4000, windowsHide: true, encoding: 'buffer' }, (err, out) => {
      resolve(err ? [] : parseWslList(out));
    });
  });
}

/**
 * How long a request to continue a conversation waits for locate. Long enough for the share of a
 * stopped distribution to start (which takes seconds, a cold boot of WSL tens of them), short
 * enough that a share which never answers does not leave the request, and its button, waiting
 * for good. The look itself goes on: a later click waits for the same one, not a new one.
 */
export const LOCATE_TIMEOUT_MS = 60_000;

/**
 * locate gave up waiting (LOCATE_TIMEOUT_MS): the distribution did not answer, which is not the
 * same as the conversation not being there. A caller that must not continue another copy instead
 * (the one on Windows) tells the user to try again.
 */
export class LocateTimeout extends Error {
  constructor() {
    super('The distribution did not answer in time.');
    this.name = 'LocateTimeout';
  }
}

export class WslConversations {
  private known: Known[] = [];
  /** Learned but not yet in the file (writing it failed). */
  private unsaved = false;
  /** The conversations the list showed or locate found, by id: the last one seen, and the one in each distribution. */
  private seen = new Map<string, Conversation>();
  private seenIn = new Map<string, Conversation>();
  private locating = new Map<string, Promise<Conversation | null>>();
  private running: { at: number; names: Promise<string[]> } | null = null;
  /**
   * The reads of a folder still out, and what each folder showed last. A read that hangs is not
   * made again while it is out: each one would hold another of Node's few file threads.
   */
  private listing = new Map<string, Promise<Conversation[]>>();
  private listed = new Map<string, Conversation[]>();

  constructor(
    private readonly deps: {
      file: string;
      now: () => number;
      listTimeoutMs?: number;
      locateTimeoutMs?: number;
      running?: () => Promise<string[]>;
      list?: (dir: string) => Conversation[] | Promise<Conversation[]>;
      find?: (id: string, dir: string) => Conversation | null | Promise<Conversation | null>;
    },
  ) {
    try {
      const raw = JSON.parse(readFileSync(deps.file, 'utf8')) as { known?: unknown };
      if (Array.isArray(raw.known)) {
        this.known = raw.known.filter(
          (k): k is Known => typeof k?.distro === 'string' && DISTRO.test(k.distro) && typeof k?.dir === 'string' && projectsDirOf(`${k.dir}/x/y.jsonl`) === k.dir,
        );
      }
    } catch {
      // Nothing learned yet.
    }
  }

  /** A Claude session in WSL named its transcript: its projects folder is remembered. */
  learn(distro: string, transcriptPath: string): void {
    const dir = projectsDirOf(transcriptPath);
    if (!dir || !DISTRO.test(distro)) return;
    if (!this.known.some((k) => k.distro.toLowerCase() === distro.toLowerCase() && k.dir === dir)) {
      this.known.push({ distro, dir });
      this.unsaved = true;
    }
    if (this.unsaved) this.save();
  }

  /** Keeps what was learned in the file; a failure is tried again at the next hook, known folder or not. */
  private save(): void {
    try {
      const tmp = `${this.deps.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ known: this.known }, null, 1));
      renameSync(tmp, this.deps.file);
      this.unsaved = false;
    } catch {
      // Still unsaved: the next hook tries again.
    }
  }

  private runningNow(): Promise<string[]> {
    const now = this.deps.now();
    if (!this.running || now - this.running.at > RUNNING_FRESH_MS) this.running = { at: now, names: (this.deps.running ?? runningDistros)() };
    return this.running.names;
  }

  /** The conversations of the running distributions, each saying which one it is in. */
  async list(limit?: number): Promise<Conversation[]> {
    if (this.known.length === 0) return [];
    const running = new Set((await this.runningNow()).map((n) => n.toLowerCase()));
    const shown = this.known.filter((k) => running.has(k.distro.toLowerCase()));
    // Each distribution is a share of its own: one slow to answer does not hold up the others.
    const found = await Promise.all(shown.map((k) => this.listDir(uncPath(k.distro, k.dir), limit)));
    const out: Conversation[] = [];
    shown.forEach((k, i) => {
      for (const c of found[i]!) {
        const tagged = { ...c, wsl: k.distro, wslConfigDir: configDirOf(k.dir) };
        this.remember(tagged);
        out.push(tagged);
      }
    });
    return out;
  }

  /** The conversations of one folder, waited for at most LIST_TIMEOUT_MS (see listing). */
  private listDir(dir: string, limit?: number): Promise<Conversation[]> {
    const key = `${limit ?? ''}|${dir}`;
    let pending = this.listing.get(key);
    if (!pending) {
      const read = Promise.resolve()
        .then(() => (this.deps.list ?? ((d) => listConversationsAsync({ dir: d, limit })))(dir))
        .then(
          (cs) => {
            this.listed.set(key, cs);
            return cs;
          },
          () => this.listed.get(key) ?? [],
        )
        .finally(() => this.listing.delete(key));
      pending = read;
      this.listing.set(key, pending);
    }
    const settled = pending;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.listed.get(key) ?? []), this.deps.listTimeoutMs ?? LIST_TIMEOUT_MS);
      timer.unref?.();
      void settled.then((cs) => {
        clearTimeout(timer);
        resolve(cs);
      });
    });
  }

  private remember(c: Conversation & { wsl: string }): void {
    this.seen.set(c.id.toLowerCase(), c);
    this.seenIn.set(`${c.wsl.toLowerCase()}|${c.id.toLowerCase()}`, c);
  }

  /**
   * A conversation the list showed or locate found, to continue in its distribution. Reads
   * nothing. With a distribution named, only the conversation seen in that one: two may hold the
   * same transcript (one cloned or imported from the other), and each is continued in its own.
   */
  find(id: string, distro?: string): Conversation | null {
    if (distro === undefined) return this.seen.get(id.toLowerCase()) ?? null;
    return this.seenIn.get(`${distro.toLowerCase()}|${id.toLowerCase()}`) ?? null;
  }

  /**
   * A conversation to continue in its distribution: one the list showed, else looked for in the
   * folders learned (a page left open across a restart of the server), without blocking: the
   * share of a distribution may take seconds to answer. `distro` is the distribution the page
   * listed the conversation in: only that one is started if it is stopped, since the user chose a
   * conversation there. The running distributions are read too (a conversation moved between
   * them); any other stopped one is never started. With no distribution named, or one that was
   * never learned, only the running ones are read: a name from a request never makes a path.
   * Rejects with LocateTimeout when the folders did not answer in time: not found is null.
   */
  locate(id: string, distro?: string): Promise<Conversation | null> {
    const key = id.toLowerCase();
    const hint = typeof distro === 'string' && DISTRO.test(distro) ? distro.toLowerCase() : '';
    // Seen already: in the distribution named, when one is; seen only in another, it is looked for
    // in the named one first, which the user chose it in.
    const shown = this.find(id, hint || undefined);
    if (shown || this.known.length === 0 || !isConversationId(id)) return Promise.resolve(shown);
    // Asked again while the folders are being read (an impatient second click): the same answer.
    const searchKey = `${key}|${hint}`;
    let search = this.locating.get(searchKey);
    if (!search) {
      search = this.search(id, hint).finally(() => this.locating.delete(searchKey));
      this.locating.set(searchKey, search);
    }
    const looking = search;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new LocateTimeout()), this.deps.locateTimeoutMs ?? LOCATE_TIMEOUT_MS);
      timer.unref?.();
      looking.then(
        (found) => {
          clearTimeout(timer);
          resolve(found);
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        },
      );
    });
  }

  private async search(id: string, hint: string): Promise<Conversation | null> {
    const running = new Set((await this.runningNow()).map((n) => n.toLowerCase()));
    const named = (k: Known): boolean => hint !== '' && k.distro.toLowerCase() === hint;
    const isRunning = (k: Known): boolean => running.has(k.distro.toLowerCase());
    // The one named first (started if need be), then the others that run already.
    for (const k of [...this.known.filter(named), ...this.known.filter((k) => !named(k) && isRunning(k))]) {
      const found = await (this.deps.find ?? findConversationAsync)(id, uncPath(k.distro, k.dir));
      if (!found) continue;
      const tagged = { ...found, wsl: k.distro, wslConfigDir: configDirOf(k.dir) };
      this.remember(tagged);
      return tagged;
    }
    return null;
  }
}
