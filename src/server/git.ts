import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { RemoteBranch, Worktree, WorktreeListing } from '../shared/types.js';
import { removeDirPatiently } from './remove-dir.js';

/**
 * The message is git's trimmed stderr, or a validation message. `code` is the code of the
 * error git was run with, when there is one (for instance ERR_CHILD_PROCESS_STDIO_MAXBUFFER).
 */
export class GitError extends Error {
  constructor(
    message: string,
    readonly code?: string | number,
  ) {
    super(message);
  }
}

/** Git did not finish in the time it was given, and was stopped where it was. */
export class GitTimeout extends GitError {}

/** A request this module turns down itself (main worktree, not a worktree, bad name...): never worth retrying. */
export class GitRefusal extends GitError {}

/**
 * What git says when a folder is still held by a process that is going away (Windows keeps the
 * cwd of a dying process busy for a moment): "Permission denied", "Device or resource busy",
 * "being used by another process", "failed to delete". Git runs with LC_ALL=C, so it is English.
 */
const BUSY = /busy|permission denied|being used|failed to delete/i;

/**
 * Runs a git operation again, a few times and a short while apart, while it fails because a folder
 * is busy. Refusals and other git errors (like changes that need force) are thrown at once.
 */
export async function retryWhileBusy<T>(
  fn: () => Promise<T>,
  o: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const attempts = o.attempts ?? 5;
  const delayMs = o.delayMs ?? 400;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 1; ; i += 1) {
    try {
      return await fn();
    } catch (e) {
      const busy = e instanceof GitError && !(e instanceof GitRefusal) && BUSY.test(e.message);
      if (!busy || i >= attempts) throw e;
      await sleep(delayMs);
    }
  }
}

const TIMEOUT_MS = 15000;
/**
 * For the commands that write the files of a worktree: checking out a large repository takes
 * minutes, not seconds, and git stopped half-way leaves a worktree that is neither there nor gone.
 */
export const CHECKOUT_TIMEOUT_MS = 15 * 60 * 1000;

/** The most git may print before it is stopped (stdout and stderr together). */
const MAX_OUTPUT = 16 * 1024 * 1024;

export type RunGit = (args: string[], cwd: string) => Promise<string>;

/** A line git writes to say how far it is ("Updating files:  12% (5686/47376)"), not what went wrong. */
const PROGRESS = /^[^:]+:\s+\d+% \(\d+\/\d+\)/;

/** What git wrote to stderr, without its progress reports (which it separates with carriage returns). */
export function withoutProgress(stderr: string): string {
  return stderr
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !PROGRESS.test(line))
    .join('\n');
}

/**
 * Runs git without a shell and returns stdout. Throws GitError when git fails, is missing, or
 * does not finish in time. Git speaks English here (LC_ALL=C), so that its messages can be recognised.
 */
export function runGit(args: string[], cwd: string, o: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<string> {
  const timeoutMs = o.timeoutMs ?? TIMEOUT_MS;
  return new Promise((resolvePromise, reject) => {
    let timedOut = false;
    let settled = false;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, ...o.env, LC_ALL: 'C', LANG: 'C' },
      // Elsewhere than Windows git leads a process group of its own, so that a timeout can stop
      // the helpers it started along with it (see killTree). execFile would not pass this on.
      detached: process.platform !== 'win32',
    });
    const settle = (fail: GitError | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (fail) reject(fail);
      else resolvePromise(Buffer.concat(out).toString());
    };
    const collect = (into: Buffer[]) => (chunk: Buffer): void => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        killTree(child);
        settle(new GitError(`git ${args[0]} printed more than ${MAX_OUTPUT / 1024 / 1024} MB.`));
        return;
      }
      into.push(chunk);
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    child.on('error', (e: NodeJS.ErrnoException) => settle(new GitError(e.message, e.code)));
    child.on('close', (code) => {
      // We stopped a git that ran past the timeout; what git had printed until then is not an error.
      if (timedOut) {
        settle(new GitTimeout(`git ${args[0]} did not finish within ${countOf(Math.round(timeoutMs / 1000), 'second', 'seconds')} and was stopped.`));
        return;
      }
      if (code === 0) {
        settle(null);
        return;
      }
      const printed = Buffer.concat(err).toString();
      const fallback = `git ${args[0]} failed${typeof code === 'number' ? ` (exit ${code})` : ''}`;
      settle(new GitError(withoutProgress(printed) || fallback, code ?? undefined));
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
  });
}

/**
 * Stops a process and what it started. Killing git.exe alone (all Node's timeout does) leaves
 * git-remote-https or ssh running on Windows, holding the connection and the lock of the refs.
 * The root is killed by taskkill together with the rest (killing it first would hide its children
 * from taskkill), and by Node only when taskkill is not there. Elsewhere git does not pass a
 * signal on to its helpers (upload-pack, ssh), and they keep its output open, so the whole
 * process group git leads is killed.
 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    child.kill();
    return;
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  try {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.on('error', () => child.kill());
    killer.on('exit', (code) => code !== 0 && child.kill());
  } catch {
    child.kill();
  }
}

let gitAvailable: Promise<boolean> | null = null;

export function hasGit(): Promise<boolean> {
  gitAvailable ??= runGit(['--version'], process.cwd()).then(
    () => true,
    () => false,
  );
  return gitAvailable;
}

function normalise(p: string): string {
  const r = resolve(p).replace(/[\\/]+$/, '');
  const slashed = r.replace(/\\/g, '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

export function samePath(a: string, b: string): boolean {
  return normalise(a) === normalise(b);
}

/** Whether `folder` is `root` or somewhere below it. */
export function isInside(folder: string, root: string): boolean {
  const f = normalise(folder);
  const r = normalise(root);
  return f === r || f.startsWith(r.endsWith('/') ? r : `${r}/`);
}

function parseWorktrees(out: string): Worktree[] {
  const list: Worktree[] = [];
  for (const block of out.split(/\r?\n\r?\n/)) {
    let w: Worktree | null = null;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        w = {
          path: resolve(line.slice('worktree '.length)),
          branch: null,
          head: '',
          isMain: list.length === 0,
          locked: false,
          prunable: false,
          bare: false,
        };
      } else if (!w) continue;
      else if (line.startsWith('HEAD ')) w.head = line.slice(5, 12);
      else if (line.startsWith('branch ')) w.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'locked' || line.startsWith('locked ')) w.locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) w.prunable = true;
      else if (line === 'bare') w.bare = true;
    }
    if (w) list.push(w);
  }
  return list;
}

/** The worktrees of the repository a folder belongs to, or null when it is in none (or git is missing). */
export async function worktreesOf(folder: string): Promise<WorktreeListing | null> {
  try {
    const top = (await runGit(['rev-parse', '--show-toplevel'], folder)).trim();
    const worktrees = parseWorktrees(await runGit(['worktree', 'list', '--porcelain'], folder));
    if (worktrees.length === 0) return null;
    return { current: resolve(top), worktrees };
  } catch {
    return null;
  }
}

function gitDirOf(worktreePath: string): string | null {
  const dotGit = join(worktreePath, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!m) return null;
    return isAbsolute(m[1]!) ? m[1]! : resolve(worktreePath, m[1]!);
  } catch {
    return null;
  }
}

function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function resolveRef(gitDir: string, ref: string): string {
  const direct = readIfExists(join(gitDir, ref));
  if (direct !== null) return direct.trim().slice(0, 7);
  // A linked worktree keeps its refs in the common directory.
  const common = readIfExists(join(gitDir, 'commondir'));
  const commonDir = common ? resolve(gitDir, common.trim()) : gitDir;
  if (commonDir !== gitDir) {
    const shared = readIfExists(join(commonDir, ref));
    if (shared !== null) return shared.trim().slice(0, 7);
  }
  const packed = readIfExists(join(commonDir, 'packed-refs'));
  if (packed) {
    for (const line of packed.split(/\r?\n/)) {
      const m = /^([0-9a-f]{40,64}) (.+)$/.exec(line);
      if (m && m[2] === ref) return m[1]!.slice(0, 7);
    }
  }
  return '';
}

/** What a worktree has checked out, read from files only, so it is cheap enough to call often. */
export function headOf(worktreePath: string): { branch: string | null; head: string } | null {
  const gitDir = gitDirOf(worktreePath);
  if (!gitDir || !existsSync(gitDir)) return null;
  const text = readIfExists(join(gitDir, 'HEAD'))?.trim();
  if (!text) return null;
  const m = /^ref:\s*(.+)$/.exec(text);
  if (m) {
    const ref = m[1]!.trim();
    return { branch: ref.replace(/^refs\/heads\//, ''), head: resolveRef(gitDir, ref) };
  }
  return { branch: null, head: text.slice(0, 7) };
}

/** Whether a worktree has uncommitted changes, and how many commits only a detached HEAD holds. */
export async function worktreeStatus(
  worktreePath: string,
): Promise<{ dirty: boolean; unreachable: number }> {
  const dirty = (await runGit(['status', '--porcelain'], worktreePath)).trim().length > 0;
  let unreachable = 0;
  if (headOf(worktreePath)?.branch === null) {
    const n = await runGit(
      ['rev-list', '--count', 'HEAD', '--not', '--branches', '--tags', '--remotes'],
      worktreePath,
    );
    unreachable = Number.parseInt(n.trim(), 10) || 0;
  }
  return { dirty, unreachable };
}

/** The local branches of the repository a folder belongs to; empty outside one. */
export async function branches(folder: string): Promise<string[]> {
  try {
    const out = await runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], folder);
    return out.split(/\r?\n/).filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

/** How long a fetch of everything may take before it is stopped: a remote can be slow, or ask for a password. */
export const FETCH_TIMEOUT_MS = 60 * 1000;
/** How long the fetches of one branch (Start from ticket, which waits for them) may take, in all, waiting included. */
export const FETCH_BRANCH_TIMEOUT_MS = 15 * 1000;

/**
 * The branches of the remotes, as last fetched (no network): without the symbolic HEADs
 * ("origin/HEAD"). Throws GitError when git fails (not a repository, no git).
 */
async function listRemoteBranches(folder: string, run: RunGit = runGit): Promise<RemoteBranch[]> {
  const remotes = (await run(['remote'], folder)).split(/\r?\n/).filter((l) => l.length > 0);
  // The longest name first: a remote "a/b" must not be read as remote "a" with branch "b/…".
  remotes.sort((a, b) => b.length - a.length);
  const out = await run(['for-each-ref', '--format=%(refname:lstrip=2)%00%(symref)', 'refs/remotes'], folder);
  const found: RemoteBranch[] = [];
  for (const line of out.split(/\r?\n/)) {
    const [ref, symref] = line.split('\0');
    if (!ref || symref) continue;
    const remote = remotes.find((r) => ref.startsWith(`${r}/`));
    if (!remote) continue;
    const name = ref.slice(remote.length + 1);
    if (name.length > 0 && name !== 'HEAD') found.push({ remote, name, ref });
  }
  return found;
}

/** The branches of the remotes as last fetched; empty outside a repository, or in one without remotes. */
export async function remoteBranches(folder: string, run: RunGit = runGit): Promise<RemoteBranch[]> {
  try {
    return await listRemoteBranches(folder, run);
  } catch {
    return [];
  }
}

/**
 * The environment of a git that must never wait for someone: no terminal prompt, no credential
 * window, no askpass program (GIT_ASKPASS set, even empty, stops git looking at core.askPass and
 * SSH_ASKPASS), and for ssh no passphrase or host key question (BatchMode, which fails instead).
 * ssh is left as it is when the user set it up themselves (GIT_SSH, GIT_SSH_COMMAND or
 * core.sshCommand): their command may not be OpenSSH, and an own one must not be replaced.
 */
async function noPromptEnv(folder: string): Promise<Record<string, string>> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never' };
  if (process.env.GIT_SSH || process.env.GIT_SSH_COMMAND) return env;
  const own = await runGit(['config', '--get', 'core.sshCommand'], folder).catch(() => '');
  if (own.trim().length === 0) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return env;
}

/** The repository a folder belongs to (its common git dir): what fetches are serialised on. */
async function repositoryKey(folder: string): Promise<string> {
  try {
    return resolve(folder, (await runGit(['rev-parse', '--git-common-dir'], folder)).trim());
  } catch {
    return folder;
  }
}

const fetching = new Map<string, { scope: string; promise: Promise<unknown> }>();

/**
 * Runs `fn` as the one fetch of the repository: asked for the same thing while it runs, a caller
 * gets the same promise; asked for something else, it waits for the running one first. Two
 * fetches at once fail on the lock of a ref ("cannot lock ref 'refs/remotes/...'"). With a
 * `deadline` (a time in ms), that wait ends there too, with a GitTimeout.
 */
async function onlyFetch<T>(folder: string, scope: string, fn: () => Promise<T>, deadline?: number): Promise<T> {
  const key = await repositoryKey(folder);
  for (;;) {
    const running = fetching.get(key);
    if (!running) break;
    if (running.scope === scope) return running.promise as Promise<T>;
    if (deadline === undefined) {
      await running.promise.catch(() => undefined);
      continue;
    }
    const left = deadline - Date.now();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<true>((r) => {
      timer = setTimeout(() => r(true), Math.max(left, 0));
    });
    const timedOut = await Promise.race([running.promise.then(() => false, () => false), late]);
    clearTimeout(timer);
    if (timedOut) throw new GitTimeout('git fetch did not finish in time and was stopped.');
  }
  const entry = { scope, promise: fn() };
  fetching.set(key, entry);
  try {
    return await entry.promise;
  } finally {
    if (fetching.get(key) === entry) fetching.delete(key);
  }
}

/**
 * Brings the branches of every remote up to date and drops those deleted there. Never prompts
 * (see noPromptEnv: it fails instead), and is stopped, with the processes it started, after
 * `timeoutMs` (FETCH_TIMEOUT_MS). Git stopped that way cannot clean up: a `.lock` file may stay
 * under refs/remotes, and the next fetch then says so; it is safe to delete once no git runs.
 */
export function fetchRemotes(folder: string, o: { timeoutMs?: number } = {}): Promise<void> {
  return onlyFetch(folder, 'all', async () => {
    await runGit(['fetch', '--all', '--prune', '--quiet'], folder, { timeoutMs: o.timeoutMs ?? FETCH_TIMEOUT_MS, env: await noPromptEnv(folder) });
  });
}

/**
 * Fetches the one branch `branch` from the remotes (origin first), until one has it, and answers
 * its name; null when none has it (or there is no remote, or `branch` is no branch name). Throws GitError when no remote could be
 * asked and none has the branch: unreachable, refused. A remote that says it has no such branch
 * loses its copy of it (refs/remotes/<remote>/<branch>), as a prune would. The whole call,
 * waiting for another fetch included, ends at `deadline` (a time in ms; by default
 * FETCH_BRANCH_TIMEOUT_MS from now), so that callers can share one budget.
 */
export async function fetchBranch(folder: string, branch: string, o: { deadline?: number } = {}): Promise<string | null> {
  // What is no branch name (a tag, "HEAD", a commit) is on no remote as a branch.
  if (!(await validateBranch(folder, branch).then(() => true, () => false))) return null;
  const until = o.deadline ?? Date.now() + FETCH_BRANCH_TIMEOUT_MS;
  return onlyFetch(folder, `branch ${branch}`, async () => {
    const remotes = (await runGit(['remote'], folder)).split(/\r?\n/).filter((l) => l.length > 0);
    remotes.sort((a, b) => Number(b === 'origin') - Number(a === 'origin'));
    const env = await noPromptEnv(folder);
    let failure: GitError | null = null;
    for (const remote of remotes) {
      const left = until - Date.now();
      if (left <= 0) {
        failure ??= new GitTimeout('git fetch did not finish in time and was stopped.');
        break;
      }
      try {
        await runGit(['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], folder, { timeoutMs: left, env });
        return remote;
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        // A remote without the branch is an answer, not a failure.
        if (/couldn't find remote ref/i.test(e.message)) await runGit(['update-ref', '-d', `refs/remotes/${remote}/${branch}`], folder).catch(() => undefined);
        else failure ??= e;
      }
    }
    if (failure) throw failure;
    return null;
  }, until);
}

function refuseDash(label: string, value: string): void {
  if (value.startsWith('-')) throw new GitRefusal(`${label} must not start with "-"`);
}

/** Returns the name when git accepts it as a branch name; throws GitError otherwise. */
export async function validateBranch(folder: string, name: string): Promise<string> {
  if (name.length === 0) throw new GitRefusal('Branch name is empty');
  refuseDash('Branch name', name);
  await runGit(['check-ref-format', '--branch', name], folder);
  return name;
}

async function listingOf(repo: string): Promise<WorktreeListing> {
  const listing = await worktreesOf(repo);
  if (!listing) throw new GitRefusal('Not a git repository');
  return listing;
}

/** Refuses a remote branch ("origin/x") this repository does not know. */
async function validateRemoteRef(folder: string, ref: string): Promise<void> {
  refuseDash('Remote branch', ref);
  // A git that fails (broken repository, no git) says so: only a ref that is not there is "No remote branch".
  if (!(await listRemoteBranches(folder)).some((b) => b.ref === ref)) throw new GitRefusal(`No remote branch ${ref}`);
}

/** Why a worktree cannot be made in this folder (it exists and is not empty), or null. */
export function worktreeFolderProblem(path: string): string | null {
  if (!existsSync(path)) return null;
  let entries: string[];
  try {
    entries = readdirSync(path);
  } catch {
    return 'The worktree path exists and is not a folder';
  }
  return entries.length > 0 ? 'The worktree folder already exists and is not empty' : null;
}

/**
 * Adds a worktree on `branch`: an existing local one, a new one from `base`, or (with `track`, a
 * remote branch such as "origin/x") a new local one that tracks it.
 */
export async function createWorktree(
  repo: string,
  o: { path: string; branch: string; newBranch: boolean; base?: string; track?: string },
): Promise<WorktreeListing> {
  if (!isAbsolute(o.path)) throw new GitRefusal('The worktree path must be absolute');
  refuseDash('Path', o.path);
  await validateBranch(repo, o.branch);
  const base = o.base ?? 'HEAD';
  refuseDash('Base', base);
  if (o.track !== undefined) await validateRemoteRef(repo, o.track);
  const taken = worktreeFolderProblem(o.path);
  if (taken) throw new GitRefusal(taken);
  // Quiet: the progress of the checkout has nowhere to be shown, and it is not an error.
  const makesBranch = o.newBranch || o.track !== undefined;
  const args =
    o.track !== undefined
      ? ['worktree', 'add', '--quiet', '--track', '-b', o.branch, '--', o.path, o.track]
      : o.newBranch
        ? ['worktree', 'add', '--quiet', '--no-track', '-b', o.branch, '--', o.path, base]
        : ['worktree', 'add', '--quiet', '--', o.path, o.branch];
  try {
    await runGit(args, repo, { timeoutMs: CHECKOUT_TIMEOUT_MS });
  } catch (e) {
    // Git stopped half-way has listed the worktree (and made the branch) already, so the same
    // request would be refused next time. It is not undone here: that deletes files.
    if (!(e instanceof GitTimeout)) throw e;
    const left = makesBranch ? `the worktree ${o.path} and the new branch ${o.branch}` : `the worktree ${o.path}`;
    throw new GitTimeout(`${e.message} It left ${left} incomplete: remove ${makesBranch ? 'them' : 'it'} before trying again.`);
  }
  return listingOf(repo);
}

/** "1 commit", "2 commits". */
export function countOf(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Deletes what is left of a folder, trying again for a few seconds while it is busy; true when it is gone. */
function removeLeftover(path: string): Promise<boolean> {
  return removeDirPatiently(path, { timeoutMs: 3000 });
}

/**
 * Removes a linked worktree (and, when asked, its branch if it is merged). `seams` lets tests
 * stand in for git and for the deletion of a leftover folder.
 */
export async function removeWorktree(
  repo: string,
  path: string,
  o: { force: boolean; deleteBranch: boolean },
  seams: { run?: RunGit; removeFolder?: (path: string) => boolean | Promise<boolean> } = {},
): Promise<{ listing: WorktreeListing; warning: string | null }> {
  const run = seams.run ?? runGit;
  refuseDash('Path', path);
  const target = (await listingOf(repo)).worktrees.find((w) => samePath(w.path, path));
  if (!target) throw new GitRefusal('Not a worktree of this repository');
  if (target.isMain) throw new GitRefusal('The main worktree cannot be removed');
  // Removing a worktree drops its HEAD: commits only a detached HEAD holds would be lost.
  if (!o.force && target.branch === null && !target.prunable) {
    const { unreachable } = await worktreeStatus(target.path);
    if (unreachable > 0) throw new GitRefusal(`${countOf(unreachable, 'commit', 'commits')} on no branch would be lost.`);
  }
  const warnings: string[] = [];
  if (target.prunable) await run(['worktree', 'prune'], repo);
  else {
    try {
      await run(['worktree', 'remove', ...(o.force ? ['--force'] : []), '--', target.path], repo);
    } catch (e) {
      // On Windows git can fail half-way on a folder another process still holds: it has deleted
      // the files and dropped the worktree from its list already, and only the folder remains.
      // The removal is done then; what is left of the folder is deleted here if it can be.
      const still = (await listingOf(repo)).worktrees.some((w) => samePath(w.path, target.path));
      if (still) throw e;
      if (existsSync(target.path) && !(await (seams.removeFolder ?? removeLeftover)(target.path))) {
        warnings.push(`The folder ${target.path} could not be fully deleted; remove it by hand.`);
      }
    }
  }
  if (o.deleteBranch && target.branch) {
    try {
      await run(['branch', '-d', '--', target.branch], repo);
    } catch (e) {
      warnings.push(e instanceof Error ? e.message : String(e));
    }
  }
  return { listing: await listingOf(repo), warning: warnings.length > 0 ? warnings.join('\n') : null };
}

/**
 * Switches a worktree to `branch`: an existing local one, a new one (`create`), or a new local
 * one tracking the remote branch `track` ("origin/x").
 */
export async function switchBranch(
  worktreePath: string,
  o: { branch: string; create: boolean; track?: string },
): Promise<void> {
  await validateBranch(worktreePath, o.branch);
  if (o.track !== undefined) {
    await validateRemoteRef(worktreePath, o.track);
    await runGit(['switch', '--quiet', '-c', o.branch, '--track', o.track], worktreePath);
    return;
  }
  await runGit(['switch', ...(o.create ? ['-c'] : []), o.branch], worktreePath);
}
