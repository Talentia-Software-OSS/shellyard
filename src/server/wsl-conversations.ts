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
const DISTRO = /^[\w.-]{1,64}$/;

/** The projects folder holding a transcript Claude Code named in Linux, or null. */
export function projectsDirOf(transcriptPath: string): string | null {
  if (!transcriptPath.startsWith('/') || transcriptPath.includes('\0')) return null;
  const at = transcriptPath.lastIndexOf('/projects/');
  return at > 0 ? transcriptPath.slice(0, at + '/projects'.length) : null;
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

export class WslConversations {
  private known: Known[] = [];
  private seen = new Map<string, Conversation>();
  private locating = new Map<string, Promise<Conversation | null>>();
  private running: { at: number; names: Promise<string[]> } | null = null;

  constructor(
    private readonly deps: {
      file: string;
      now: () => number;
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
    if (this.known.some((k) => k.distro.toLowerCase() === distro.toLowerCase() && k.dir === dir)) return;
    this.known.push({ distro, dir });
    try {
      const tmp = `${this.deps.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ known: this.known }, null, 1));
      renameSync(tmp, this.deps.file);
    } catch {
      // Learned again at the next hook.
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
    const out: Conversation[] = [];
    for (const k of this.known) {
      if (!running.has(k.distro.toLowerCase())) continue;
      const dir = uncPath(k.distro, k.dir);
      for (const c of await (this.deps.list ?? ((d) => listConversationsAsync({ dir: d, limit })))(dir)) {
        const tagged = { ...c, wsl: k.distro };
        this.seen.set(c.id.toLowerCase(), tagged);
        out.push(tagged);
      }
    }
    return out;
  }

  /** A conversation the list showed or locate found, to continue in its distribution. Reads nothing. */
  find(id: string): Conversation | null {
    return this.seen.get(id.toLowerCase()) ?? null;
  }

  /**
   * A conversation to continue in its distribution: one the list showed, else looked for in the
   * folders learned (a page left open across a restart of the server), without blocking: the
   * share of a distribution may take seconds to answer. The running distributions are read first;
   * a stopped one is started only when none of those holds the conversation. Asked only when the
   * user continues a conversation that is not on Windows, so starting one is fine.
   */
  locate(id: string): Promise<Conversation | null> {
    const key = id.toLowerCase();
    const shown = this.find(id);
    if (shown || this.known.length === 0 || !isConversationId(id)) return Promise.resolve(shown);
    // Asked again while the folders are being read (an impatient second click): the same answer.
    let search = this.locating.get(key);
    if (!search) {
      search = this.search(id).finally(() => this.locating.delete(key));
      this.locating.set(key, search);
    }
    return search;
  }

  private async search(id: string): Promise<Conversation | null> {
    const running = new Set((await this.runningNow()).map((n) => n.toLowerCase()));
    const isRunning = (k: Known): boolean => running.has(k.distro.toLowerCase());
    for (const k of [...this.known.filter(isRunning), ...this.known.filter((k) => !isRunning(k))]) {
      const found = await (this.deps.find ?? findConversationAsync)(id, uncPath(k.distro, k.dir));
      if (!found) continue;
      const tagged = { ...found, wsl: k.distro };
      this.seen.set(found.id.toLowerCase(), tagged);
      return tagged;
    }
    return null;
  }
}
