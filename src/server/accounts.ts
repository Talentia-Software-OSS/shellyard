import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { uncPath } from './wsl-conversations.js';

// Which Claude account a session uses. Plan limits belong to an account (in an organisation),
// and sessions here may use several: Claude Code on Windows and inside WSL each have their own
// login, and a launcher may point CLAUDE_CONFIG_DIR at another. The status payload does not say,
// so the session's status line says where its configuration is (see statusline.ts), and the
// account is read from Claude Code's global config there: `<home>/.claude.json`, where home is
// CLAUDE_CONFIG_DIR when set, else the user's home folder.
//
// The place comes from a hosted session, trusted only as far as the hook token goes: it is
// bounded, and a Windows network path is refused (opening one would make Windows connect to
// another machine, and hand it the user's credentials).

export interface Account {
  /** Stable, opaque: the same account in another config folder gets the same key. */
  key: string;
  /** What the page shows: the organisation's name, else the email address, shortened. */
  label: string;
}

const MAX_PATH = 1024;
/** Claude Code's global config keeps history too; past this size it is not read at all. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;
// Not starting with a dot: "." and ".." would name another folder of \\wsl$ than a distribution's.
const DISTRO = /^(?!\.)[\w.-]{1,64}$/;
const MAX_CACHED = 32;
/**
 * How long a report waits for its account. The share of a distribution may stop answering, and a
 * look at it then never ends: the report goes on without the account (its plan limits are left
 * out) rather than holding up the status, the prompts of schedules and the usage of the session.
 * Reports that come while that look is still out do not wait for it again.
 */
export const LOOKUP_TIMEOUT_MS = 1_500;
/**
 * A look still out after this long is given up on and a new one is made: one that never ends
 * (a share that hung) must not leave the account's limits out until ShellYard restarts.
 */
export const STALE_LOOKUP_MS = 30_000;
/**
 * How many given-up looks may still be out, over all places, before no new one is made. A look
 * that hangs holds one of Node's few file threads for as long as it hangs: past this many, a
 * new look would only take another, until the server's every file access waits. A new look is
 * made again once one of them ends.
 */
export const MAX_ABANDONED_LOOKUPS = 1;

const hash = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** The email address with most of its local part hidden: "j…@example.com". */
export function shortEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return email.slice(0, 40);
  return `${email[0]}…${email.slice(at)}`.slice(0, 60);
}

/** The account in a `.claude.json`; null when it holds none (an API key, no login yet). */
export function accountOf(text: string): Account | null {
  return parseAccount(text)?.account ?? null;
}

/**
 * The account in a `.claude.json`, or null when the text is not JSON: a file read while Claude
 * Code was writing it, which says nothing of the account (unlike a file that names none).
 */
function parseAccount(text: string): { account: Account | null } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  return { account: accountIn(raw) };
}

function accountIn(raw: unknown): Account | null {
  const o = (raw as { oauthAccount?: unknown } | null)?.oauthAccount;
  if (typeof o !== 'object' || o === null) return null;
  const a = o as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 200) : '');
  const id = str(a.accountUuid);
  if (!id) return null;
  const org = str(a.organizationUuid);
  const email = str(a.emailAddress);
  const orgName = str(a.organizationName).trim();
  // A personal organisation is named after the email ("x@y.com's Organization"): the email says more.
  const label = orgName && !orgName.includes('@') ? `${orgName}${email ? ` · ${shortEmail(email)}` : ''}` : email ? shortEmail(email) : 'Claude account';
  return { key: `a:${hash(`${id}|${org}`)}`, label: label.slice(0, 100) };
}

/** Where a session's account is to be read from: the file and a key for when it names none. */
export function accountFile(place: { home: string; distro: string | null }): { file: string; fallbackKey: string; fallbackLabel: string } | null {
  const { distro } = place;
  // The status line sends the folder percent-encoded (a header carries no other characters). It is
  // decoded first, so that every check below is made on the path itself (%5C%5C is two backslashes).
  let home: string;
  try {
    home = decodeURIComponent(place.home);
  } catch {
    return null;
  }
  if (!home || home.length > MAX_PATH || home.includes('\0')) return null;
  if (distro !== null) {
    if (!DISTRO.test(distro) || !home.startsWith('/')) return null;
    return {
      file: `${uncPath(distro, home.replace(/\/+$/, ''))}\\.claude.json`,
      fallbackKey: `loc:${hash(`wsl|${distro.toLowerCase()}|${home}`)}`,
      fallbackLabel: `WSL · ${distro}`,
    };
  }
  // A network path is never opened: \\server\share, //server/share, and \\?\UNC\... alike.
  if (/^[\\/]{2}/.test(home) || !win32.isAbsolute(home) && !home.startsWith('/')) return null;
  return { file: join(home, '.claude.json'), fallbackKey: `loc:${hash(`host|${home.toLowerCase()}`)}`, fallbackLabel: 'This machine' };
}

interface Cached {
  mtimeMs: number;
  size: number;
  account: Account | null;
}

/**
 * Reads and remembers accounts. A status report costs a stat of the file, in WSL as on Windows,
 * so that a /login to another account is seen at the first report after it, and the readings
 * that follow it are never put to the old one; the file is parsed again only when it changed.
 */
export class AccountResolver {
  private readonly cache = new Map<string, Cached>();
  private readonly reading = new Map<string, { read: Promise<Account | null>; since: number }>();
  /** Looks given up on (see STALE_LOOKUP_MS) that have not ended yet. */
  private readonly abandoned = new Set<Promise<Account | null>>();

  constructor(private readonly deps: { now?: () => number; stat?: typeof stat; readFile?: (file: string) => Promise<string>; timeoutMs?: number } = {}) {}

  /**
   * The account of a place. Null when it cannot be told right now (the share of a distribution
   * not answering, or not within LOOKUP_TIMEOUT_MS): the readings of that report are then left
   * out rather than put to a guess.
   */
  of(place: { home: string; distro: string | null }): Promise<Account | null> {
    const where = accountFile(place);
    if (!where) return Promise.resolve(null);
    const now = (this.deps.now ?? Date.now)();
    let pending = this.reading.get(where.file);
    if (pending && now - pending.since >= STALE_LOOKUP_MS && this.abandoned.size < MAX_ABANDONED_LOOKUPS) {
      // Given up on: it ends when it ends, and leaves the cache and the new look alone then.
      const stale = pending.read;
      this.abandoned.add(stale);
      void stale.finally(() => this.abandoned.delete(stale));
      pending = undefined;
    }
    if (!pending) {
      const entry: { read: Promise<Account | null>; since: number } = { read: Promise.resolve(null), since: now };
      const current = (): boolean => this.reading.get(where.file) === entry;
      entry.read = this.read(where, current).finally(() => {
        if (current()) this.reading.delete(where.file);
      });
      pending = entry;
      this.reading.set(where.file, pending);
    }
    const left = (this.deps.timeoutMs ?? LOOKUP_TIMEOUT_MS) - (now - pending.since);
    if (left <= 0) return Promise.resolve(null);
    const { read } = pending;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), left);
      timer.unref?.();
      void read.then(
        (account) => {
          clearTimeout(timer);
          resolve(account);
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        },
      );
    });
  }

  private remember(file: string, entry: Cached): void {
    this.cache.delete(file);
    if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(file, entry);
  }

  /** `current`: whether this look is still the one of its place; a given-up one remembers nothing. */
  private async read(where: { file: string; fallbackKey: string; fallbackLabel: string }, current: () => boolean = () => true): Promise<Account | null> {
    const fallback = { key: where.fallbackKey, label: where.fallbackLabel };
    const known = this.cache.get(where.file);
    let s: { mtimeMs: number; size: number };
    try {
      s = await (this.deps.stat ?? stat)(where.file);
    } catch (e) {
      // No file: never logged in there (an API key, say). The place stands for the account, which
      // may show one account twice, never two as one; remembered like a file that names none.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        if (current()) this.remember(where.file, { mtimeMs: -1, size: -1, account: null });
        return fallback;
      }
      // Not answering: what was known of it, else nothing.
      return known ? (known.account ?? fallback) : null;
    }
    if (known && known.mtimeMs === s.mtimeMs && known.size === s.size) return known.account ?? fallback;
    try {
      const parsed = s.size > MAX_FILE_BYTES ? { account: null } : parseAccount(await (this.deps.readFile ?? ((f) => readFile(f, 'utf8')))(where.file));
      // Not JSON: read while being written. Nothing is remembered, so that the next report reads
      // it again, and this one is put to the account known there, else left out.
      if (!parsed) return known ? (known.account ?? fallback) : null;
      const { account } = parsed;
      if (current()) this.remember(where.file, { mtimeMs: s.mtimeMs, size: s.size, account });
      return account ?? fallback;
    } catch {
      return known ? (known.account ?? fallback) : null;
    }
  }
}
