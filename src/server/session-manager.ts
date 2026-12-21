import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Conversation, SessionGit, WorktreeListing, CreateSessionRequest, HookName, PermissionChoice, Profile, SessionInfo, SessionKind, Story, TerminalBackground, TerminalFont } from '../shared/types.js';
import { normalizeBackground } from './backgrounds.js';
import { normalizeFont } from './fonts.js';
import { findConversation, firstPromptOf } from './conversations.js';
import type { RestoreEntry } from './restore.js';
import { withoutClaudeSessionMarkers, type HookRequest } from './claude-launch.js';
import { AgentLaunchError, adapterOf, cleanupLaunch, CONVERSATION_KIND, CONVERSATION_LAUNCHER, type AgentReport } from './agents.js';
import { followsStatus, traitsOf } from '../shared/agents.js';
import type { Config } from './config.js';
import { headOf, isInside, samePath, worktreesOf } from './git.js';
import { isTerminalReport } from './input.js';
import { PtySession, type PtyFactory, type Snapshot } from './pty-session.js';
import { applyOrder } from './order.js';
import { detectProfiles, resolveExecutable, systemProgram, toLaunch } from './shells.js';
import { initialState, reduce, type StatusEvent } from './state.js';
import { pasteOf } from './prompt-delivery.js';
import { decideTitle, isBlankName, titleHead, type TitleState } from './session-title.js';
import { promptRefusal, type PromptRefusal } from '../shared/sessions.js';

/** Between the paste of a prompt and Enter, so that Claude Code has taken the paste in as one piece. */
const PROMPT_ENTER_DELAY_MS = 400;

export interface ManagerDeps {
  ptyFactory: PtyFactory;
  now: () => number;
  config: () => Config;
  port: number;
  hookToken: string;
  hookScriptPath: string;
  statusScriptPath: string;
  /** The generic report script of the other AI tools. Defaults to report.js beside the hook script. */
  reportScriptPath?: string;
  /** Profiles offered without configuration. Defaults to what is installed on this machine. */
  builtins?: () => Profile[];
  /** The current stories, to validate a session's story and borrow its folder and colour. */
  stories?: () => Story[];
  /** Looks up a saved Claude Code conversation. Defaults to reading Claude Code's own files. */
  findConversation?: (id: string) => Conversation | null;
  /** A conversation held in WSL that is known already, without reading anything (see wsl-conversations.ts). */
  findWslConversation?: (id: string, distro?: string) => Conversation | null;
  /**
   * The wsl.exe a conversation held in WSL is continued with. Defaults to the one in System32 on
   * Windows: a bare name is looked up on PATH, where a user-writable folder may come first.
   */
  wslProgram?: string;
  /** Reads the git worktrees around a folder. Defaults to running git. */
  gitOf?: (folder: string) => Promise<WorktreeListing | null>;
  /** Reads the branch and commit of a worktree. Defaults to reading its HEAD file. */
  headOf?: (worktree: string) => { branch: string | null; head: string } | null;
}

/** wsl.exe by full path on Windows (see systemProgram); elsewhere, where it is never real, by name. */
export function defaultWslProgram(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? systemProgram('wsl.exe') : 'wsl';
}

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;
const DEFAULT_COLOR = '#888888';
/** Output arriving this soon after the user typed is taken to be the echo of that typing. */
const ECHO_WINDOW_MS = 500;
/** An idle session of a tool followed from its output starts working only if the user typed this recently. */
const ANSWER_WINDOW_MS = 120_000;
/**
 * Output arriving this soon after a resize is taken to be the program repainting. Showing a
 * waiting session resizes its terminal, so without this the repaint would read as "it is
 * working again" and the session would drop out of sight just as it was put on screen.
 */
const REPAINT_WINDOW_MS = 1500;
/** A stopped process not reported gone after this long is not waited for any more. */
const DYING_MS = 10000;
/**
 * How long after its process ended a session that did not end cleanly is still restored at the
 * next start. An installer kills the terminals, then runs for a while (a UAC prompt, a virus
 * scan, the copying of files) before the server is stopped: 30 s on a quiet machine, so the
 * window is ten times that, to cover a slow one. The cost of a wide window is small: only a
 * session that crashed or was killed in the last minutes comes back without being asked for.
 */
export const RESTORE_GRACE_MS = 300_000;
/**
 * After SessionEnd, reports this recent are taken for late ones from the Claude Code that ended
 * (a status line is sent with a 2 s timeout, and in WSL through a Node started for it).
 */
const ENDED_GRACE_MS = 5000;
/** How many ended runs of Claude Code a session remembers, to know their late reports by. */
const ENDED_RUNS_KEPT = 32;

interface Entry {
  info: SessionInfo;
  pty: PtySession | null;
  lastOutputAt: number;
  lastInputAt: number;
  lastResizeAt: number;
  profileId: string | null;
  /** The model asked for at launch; info.model may later show what Claude Code reports. */
  launchModel: string | null;
  /** For a Claude session, the conversation it holds, as far as is known. */
  conversationId: string | null;
  /** Counts git lookups, so that only the latest one started is applied. */
  gitSeq: number;
  /** Counts the processes started, so that the callbacks of a replaced one are ignored. */
  generation: number;
  /** Conversations replaced by restartIn: late reports naming them come from a stopped process. */
  retired: Set<string>;
  /** The environment the launcher adds to every start of this session. */
  env: Record<string, string>;
  /** A question Claude announced (PreToolUse of AskUserQuestion), shown once it blocks on it. */
  asked: HookRequest | null;
  /** The raw command of the permission request on screen, kept off the info the page gets. */
  pendingCommand: { requestId: string; command: string | null } | null;
  /** Claude Code has drawn its main screen (its first status line came): typing now reaches it. */
  ready: boolean;
  /** The user chose the name (at creation or by renaming): a restart as a shell keeps it. */
  named: boolean;
  /** Same for the colour (the story's colour counts as chosen). */
  coloured: boolean;
  /** When the process of a started session ended; null while it runs or if it never started. */
  exitedAt: number | null;
  /** Saves the list again once the grace window of an exited session has closed. */
  graceTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Claude Code ended (SessionEnd) in a process still running, such as `claude; exec bash`: its
   * conversation is free to resume elsewhere until another hook or status line says it is back.
   */
  claudeEnded: boolean;
  /**
   * When the last SessionEnd came (see ENDED_GRACE_MS); null once a Claude Code continuing the
   * ended conversation started there since (SessionStart), which ends the wait for late reports.
   */
  endedAt: number | null;
  /** The conversation the Claude Code that ended was holding: its late reports name it. */
  endedConversation: string | null;
  /**
   * The run of Claude Code reporting here (SHELLYARD_RUN, new at each start, sent with every
   * hook and status line), and the runs that ended, with when. A report naming a run that ended
   * less than ENDED_GRACE_MS ago is late, whatever conversation it names: a dead process's
   * reports give up within seconds, so one heard later comes from a process still running
   * after all (a SessionEnd it outlived, another process sharing its run) and is followed.
   * The conversation is only guessed from for reports naming no run.
   */
  run: string | null;
  endedRuns: Map<string, number>;
  /**
   * Claude Code in WSL, brought back after a restart: it continues its conversation if Linux
   * holds the transcript, else starts it (the server cannot look there; see wsl.ts).
   */
  resumeIfPresent: boolean;
  /** Arguments for Claude Code of the server's own (a schedule's permission mode), kept for every start. */
  claudeArgs: string[];
  /** The title decided for the conversation held (see session-title.ts); in memory only, null when none. */
  title: TitleState | null;
  /** The conversation a /clear started (its SessionStart), until its first prompt is titled. */
  clearedConversation: string | null;
  /** The name at the last decided prompt, when the terminal was renamed since (see `update`); in memory only. */
  previousName?: string;
}

/**
 * The keys that answer Claude Code's permission menu: Enter takes "Yes", the first choice and
 * the one selected when the menu opens; Escape refuses. "area" is "Yes" here; the rule it adds
 * is ShellYard's own.
 */
const ANSWER_KEYS: Record<PermissionChoice, string> = { once: '\r', area: '\r', deny: '\x1b' };

export type AnswerOutcome = 'answered' | 'stale' | 'missing';

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where a session working in `cwd` should start in another worktree: the same sub-folder of
 * `to` when `cwd` is inside the worktree `from` and that sub-folder exists, else `to` itself.
 */
export function mapIntoWorktree(cwd: string, from: string, to: string, exists: (p: string) => boolean = isDirectory): string {
  const parts: string[] = [];
  let dir = cwd;
  while (!samePath(dir, from)) {
    const parent = dirname(dir);
    if (parent === dir) return to;
    parts.unshift(basename(dir));
    dir = parent;
  }
  if (parts.length === 0) return to;
  const sep = to.includes('\\') ? '\\' : '/';
  const candidate = to.replace(/[\\/]+$/, '') + sep + parts.join(sep);
  return exists(candidate) ? candidate : to;
}

function sameGit(a: SessionGit | null, b: SessionGit | null): boolean {
  if (!a || !b) return a === b;
  return a.worktree === b.worktree && a.branch === b.branch && a.head === b.head && a.isMain === b.isMain && a.worktreeCount === b.worktreeCount;
}

export class SessionManager {
  private readonly entries = new Map<string, Entry>();
  private readonly changeCbs: Array<(sessions: SessionInfo[]) => void> = [];
  private readonly outputCbs: Array<(id: string, data: string) => void> = [];
  private readonly closedCbs: Array<(entry: RestoreEntry, sessionId: string) => void> = [];
  /** Processes stopped (session closed or restarted elsewhere) that have not ended yet, with their folders. */
  private readonly dying = new Set<{ folders: string[]; since: number }>();

  constructor(private readonly deps: ManagerDeps) {}

  /**
   * Stops a session's process. Until it has ended its folders count as in use, as Windows keeps
   * the working folder of a process busy until it is gone.
   */
  private stop(entry: Entry): void {
    const pty = entry.pty;
    entry.pty = null;
    if (!pty) return;
    if (!pty.hasExited) {
      const { info } = entry;
      const record = {
        folders: [info.cwd, info.liveCwd, info.git?.worktree].filter((f): f is string => typeof f === 'string'),
        since: this.deps.now(),
      };
      this.dying.add(record);
      pty.onExit(() => this.dying.delete(record));
    }
    pty.kill();
    pty.dispose();
  }

  /** Whether a process of a session, running or still ending, works in this folder or below it. */
  hasLiveProcessIn(folder: string): boolean {
    const now = this.deps.now();
    for (const d of this.dying) {
      if (now - d.since > DYING_MS) this.dying.delete(d);
      else if (d.folders.some((f) => isInside(f, folder))) return true;
    }
    for (const e of this.entries.values()) {
      if (!e.pty || e.pty.hasExited || e.info.status === 'exited') continue;
      const folders = [e.info.cwd, e.info.liveCwd, e.info.git?.worktree];
      if (folders.some((f) => typeof f === 'string' && isInside(f, folder))) return true;
    }
    return false;
  }

  list(): SessionInfo[] {
    return [...this.entries.values()].map((e) => ({ ...e.info }));
  }

  get(id: string): SessionInfo | null {
    const e = this.entries.get(id);
    return e ? { ...e.info } : null;
  }

  /** Puts the sessions in the given order (see applyOrder). */
  reorder(ids: string[]): void {
    const next = applyOrder([...this.entries.values()], ids, (e) => e.info.id);
    this.entries.clear();
    for (const e of next) this.entries.set(e.info.id, e);
    this.emitChange();
  }

  /**
   * All profiles a session can be created from: the user's own first, then the built-in
   * ones. A built-in profile the user has changed keeps its place and shows the saved version.
   */
  profiles(): Profile[] {
    const saved = this.deps.config().profiles;
    const builtins = (this.deps.builtins ?? detectProfiles)();
    const builtinIds = new Set(builtins.map((p) => p.id));
    const own = saved.filter((p) => !builtinIds.has(p.id));
    const all = [...own, ...builtins.map((b) => saved.find((p) => p.id === b.id) ?? b)];
    return applyOrder(all, this.deps.config().profileOrder ?? [], (p) => p.id);
  }

  /** A conversation saved on this machine (not one held in WSL), or null. */
  savedConversation(id: string): Conversation | null {
    return (this.deps.findConversation ?? findConversation)(id);
  }

  /**
   * Creates a session. A bad folder, an unknown command or a failed start does not throw:
   * the session is created already exited, carrying the reason, so the UI can show it.
   */
  create(req: CreateSessionRequest, opts: { continueConversation?: string; conversation?: Conversation | null; claudeArgs?: string[] } = {}): SessionInfo {
    const now = this.deps.now();
    const id = randomUUID();
    let profile: Profile | undefined;
    let problem: string | null = null;

    // Continuing a saved conversation. One of Claude Code's is looked up: it decides the folder,
    // and the built-in launcher runs it. Another kind that keeps conversations (a session
    // reopened or restored) continues its own, by id, with its own launcher and folder.
    const resumeKind = req.resume !== undefined && req.kind && req.kind !== CONVERSATION_KIND && traitsOf(req.kind).conversations ? req.kind : null;
    let conversation: Pick<Conversation, 'id' | 'cwd' | 'title' | 'customTitle' | 'wsl' | 'wslConfigDir'> | null = null;
    if (resumeKind) {
      if (!CONVERSATION_ID.test(req.resume!)) problem = 'This conversation id is not valid.';
      else {
        conversation = { id: req.resume!, cwd: '', title: '' };
        problem = this.alreadyOpen(conversation.id);
      }
    } else if (req.resume !== undefined) {
      // Looked up already by a caller that could wait for it (a conversation held in WSL), or here.
      // Listed in a distribution, it is that one's copy that was chosen, even if Windows has one.
      // Never the Windows copy in its place: it may be older, in another folder and environment.
      if (opts.conversation !== undefined) conversation = opts.conversation;
      else if (req.resumeWsl) conversation = this.deps.findWslConversation?.(req.resume, req.resumeWsl) ?? null;
      else conversation = this.savedConversation(req.resume) ?? this.deps.findWslConversation?.(req.resume) ?? null;
      if (!conversation) problem = 'Conversation not found. It may have been deleted, or nothing was ever asked in it.';
      else problem = this.alreadyOpen(conversation.id);
    } else if (opts.continueConversation !== undefined) {
      // Continued by its id alone (Claude Code in WSL): it must not be open in another session either.
      problem = this.alreadyOpen(opts.continueConversation);
    }

    // A conversation held in WSL is continued there, in its folder; the session's own folder
    // stays a Windows one (the Linux one would not exist for the terminal).
    const inWsl = conversation?.wsl ?? null;
    const profileId = req.profileId ?? (req.resume !== undefined && !resumeKind && !inWsl ? CONVERSATION_LAUNCHER : undefined);
    if (profileId) {
      profile = this.profiles().find((p) => p.id === profileId);
      // A resumed session may name its command itself (when it is brought back after a restart).
      if (!profile && !(req.resume !== undefined && req.command)) problem ??= `Launcher not found: ${profileId}`;
    }

    const kind: SessionKind = resumeKind ?? (req.resume !== undefined ? CONVERSATION_KIND : (req.kind ?? profile?.kind ?? 'shell'));
    const traits = traitsOf(kind);
    const command = (req.command ?? (inWsl ? (this.deps.wslProgram ?? defaultWslProgram()) : profile?.command) ?? '').trim();
    const args = req.args ?? (inWsl && conversation ? (adapterOf(CONVERSATION_KIND)?.wslResumeArgs(inWsl, conversation.cwd, conversation.wslConfigDir) ?? []) : (profile?.args ?? []));
    const story = req.storyId ? this.story(req.storyId) : undefined;
    // A session started inside a story works in the story's folder unless told otherwise.
    const cwd = (inWsl ? '' : conversation?.cwd) || (req.cwd ?? '').trim() || story?.cwd || profile?.cwd || homedir();
    const model = traits.models ? (req.model !== undefined ? req.model : (profile?.model ?? null)) || null : null;
    // A conversation with a custom title of the form `<name> · <text>`, resumed with no name given, gives its
    // name back to the terminal, which counts as named: after /clear the title it carries is replaced
    // by one for the new conversation. Not in WSL, which gets no titles (see titled).
    const resumedName = req.resume !== undefined && req.named === undefined && (req.name ?? '').trim() === '' && conversation?.customTitle && !inWsl ? titleHead(conversation.customTitle) : null;
    const name = (req.name ?? '').trim() || resumedName || conversation?.title.slice(0, 48) || profile?.name || basename(command) || 'session';
    const color = (req.color ?? '').trim() || story?.color || profile?.color || DEFAULT_COLOR;

    const info: SessionInfo = {
      id,
      kind,
      storyId: story?.id ?? null,
      name,
      color,
      cwd,
      command,
      args,
      model,
      ...initialState(kind),
      statusSince: now,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      exitCode: null,
      error: null,
      resumed: false,
      // The request decides if it says anything (null included); otherwise the profile does.
      background: req.background !== undefined ? normalizeBackground(req.background) : normalizeBackground(profile?.background),
      font: req.font !== undefined ? normalizeFont(req.font) : normalizeFont(profile?.font),
      git: null,
      liveCwd: null,
      pending: null,
    };
    const entry: Entry = {
      info,
      pty: null,
      lastOutputAt: now,
      lastInputAt: 0,
      lastResizeAt: 0,
      profileId: profile?.id ?? null,
      launchModel: model,
      // A new session that keeps conversations is started under its own id, which is then its
      // conversation's id, if its program lets ShellYard choose; otherwise the program names it.
      conversationId: traits.conversations ? (conversation?.id ?? opts.continueConversation ?? (adapterOf(kind)?.namesConversation ? id : null)) : null,
      gitSeq: 0,
      generation: 0,
      exitedAt: null,
      graceTimer: null,
      retired: new Set(),
      env: { ...(profile?.env ?? {}) },
      asked: null,
      pendingCommand: null,
      ready: false,
      named: req.named ?? ((req.name ?? '').trim() !== '' || resumedName !== null),
      title: null,
      clearedConversation: null,
      coloured: req.coloured ?? ((req.color ?? '').trim() !== '' || !!story?.color),
      claudeEnded: false,
      endedAt: null,
      endedConversation: null,
      run: null,
      endedRuns: new Map(),
      resumeIfPresent: traits.conversations && opts.continueConversation !== undefined && !conversation,
      // Given by the server (never by a request): for the program, not for the launcher's command,
      // which in WSL is wsl.exe's (see prepareClaudeLaunch).
      claudeArgs: adapterOf(kind) ? [...(opts.claudeArgs ?? [])] : [],
    };
    this.entries.set(id, entry);

    problem ??= this.start(entry, cwd, conversation?.id ?? null);
    // A session that may continue its conversation in WSL counts as resumed: Claude Code then
    // reports the totals of its earlier runs, which were counted already (see UsageStore.record).
    if (!problem) info.resumed = conversation !== null || entry.resumeIfPresent;
    else this.failStart(entry, problem);
    this.emitChange();
    if (!problem) this.refreshGit(id).catch(() => undefined);
    return { ...info };
  }

  /** Why a conversation cannot be continued in another session: one still running holds it. Else null. */
  private alreadyOpen(conversationId: string): string | null {
    const openIn = this.openConversations().get(conversationId);
    const holder = openIn ? this.entries.get(openIn) : undefined;
    return holder ? `This conversation is already open here, in "${holder.info.name}".` : null;
  }

  /**
   * Starts the process of a session in a folder. Returns why it could not, or null.
   * A Claude session continues `resumeId` if given, else starts its `conversationId`.
   */
  private start(entry: Entry, cwd: string, resumeId: string | null): string | null {
    const { info } = entry;
    const { command, args } = info;
    if (!command) return 'No command was given.';
    if (!isDirectory(cwd)) return `Folder does not exist: ${cwd}`;
    const resolved = resolveExecutable(command);
    if (!resolved) return `Command not found: ${command}`;
    try {
      let launchArgs = args;
      const env: Record<string, string> = { ...withoutClaudeSessionMarkers(process.env), ...entry.env };
      const adapter = adapterOf(info.kind);
      if (adapter) {
        const launch = adapter.launch({
          sessionId: info.id,
          port: this.deps.port,
          hookToken: this.deps.hookToken,
          hookScriptPath: this.deps.hookScriptPath,
          statusScriptPath: this.deps.statusScriptPath,
          reportScriptPath: this.deps.reportScriptPath ?? join(dirname(this.deps.hookScriptPath), 'report.js'),
          command,
          args,
          ownArgs: entry.claudeArgs,
          env,
          model: entry.launchModel,
          resumeId,
          conversationId: entry.conversationId,
          resumeIfPresent: entry.resumeIfPresent,
        });
        launchArgs = launch.args;
        Object.assign(env, launch.env);
      }
      entry.pty = new PtySession(this.deps.ptyFactory, toLaunch(resolved, launchArgs), {
        cwd,
        env,
        cols: info.cols,
        rows: info.rows,
      });
      this.wire(entry);
      return null;
    } catch (e) {
      if (e instanceof AgentLaunchError) return e.message;
      return `Could not start ${command}: ${(e as Error).message}`;
    }
  }

  private failStart(entry: Entry, problem: string): void {
    entry.info.status = 'exited';
    entry.info.reason = null;
    entry.info.error = problem;
    cleanupLaunch(entry.info.id);
  }

  /**
   * Stops a session's process, without reporting it as closed, and starts the same command
   * again in another worktree, keeping the session's id and properties. A Claude session
   * starts a new conversation there. Works on exited sessions too. Null for an unknown id.
   */
  restartIn(id: string, worktree: string): SessionInfo | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const { info } = entry;
    const from = info.git?.worktree ?? info.cwd;
    return this.relaunch(entry, mapIntoWorktree(info.liveCwd ?? info.cwd, from, worktree));
  }

  /**
   * Starts a session that has exited again, in the folder it was last in, keeping its id, name,
   * colour, area and place: with its own command, or with `shell`, a shell launcher (the
   * session becomes a shell; a shell session just starts again, whatever `shell` says). A Claude
   * session starts a new conversation. When an agent becomes a shell it takes the launcher's name
   * and colour, unless the user chose its own. Null for an unknown id; 'running' while its
   * process still runs.
   */
  restart(id: string, shell?: Profile): SessionInfo | null | 'running' {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const { info } = entry;
    if (info.status !== 'exited') return 'running';
    if (shell && info.kind !== 'shell') {
      // Explicit: relaunch() retires a conversation only while the kind keeps conversations, and
      // the kind is switched to 'shell' just below, so it would never retire this one.
      if (entry.conversationId) entry.retired.add(entry.conversationId);
      if (!entry.named) info.name = shell.name;
      if (!entry.coloured) info.color = shell.color;
      info.kind = 'shell';
      info.command = shell.command;
      info.args = [...shell.args];
      info.model = null;
      entry.env = { ...shell.env };
      entry.profileId = shell.id;
      entry.launchModel = null;
      entry.conversationId = null;
      entry.claudeArgs = [];
      entry.resumeIfPresent = false;
    }
    // The folder it last reported, if it still exists; else the one it started in.
    const cwd = info.liveCwd && isDirectory(info.liveCwd) ? info.liveCwd : info.cwd;
    return this.relaunch(entry, cwd);
  }

  private relaunch(entry: Entry, cwd: string): SessionInfo {
    const { info } = entry;
    const id = info.id;
    const now = this.deps.now();

    // Callbacks of the old process are ignored from here on, its exit included: it must
    // neither close the session nor remove the settings file of the new process.
    entry.generation++;
    entry.exitedAt = null;
    this.clearGrace(entry);
    this.stop(entry);
    cleanupLaunch(id);

    Object.assign(info, initialState(info.kind));
    info.statusSince = now;
    info.exitCode = null;
    info.error = null;
    info.resumed = false;
    info.liveCwd = null;
    info.pending = null;
    entry.asked = null;
    entry.ready = false;
    // The titles decided belong to the process replaced (a restart as a shell goes through here too).
    entry.title = null;
    entry.clearedConversation = null;
    // Told to the page with the rest of the new state, by the emitChange below.
    entry.claudeEnded = false;
    entry.endedAt = null;
    entry.endedConversation = null;
    // The process replaced ran Claude Code for the last time: what it still sends is late.
    if (entry.run) this.addEndedRun(entry, entry.run);
    entry.run = null;
    delete info.claudeEnded;
    info.cwd = cwd;
    if (traitsOf(info.kind).conversations) {
      if (entry.conversationId) entry.retired.add(entry.conversationId);
      entry.conversationId = adapterOf(info.kind)?.namesConversation ? randomUUID() : null;
      entry.resumeIfPresent = false;
      info.model = entry.launchModel;
    }
    entry.lastOutputAt = now;
    entry.lastInputAt = 0;
    entry.lastResizeAt = 0;

    const problem = this.start(entry, cwd, null);
    if (problem) {
      // The session is in another folder now: the git it had no longer describes it.
      entry.gitSeq++;
      info.git = null;
      this.failStart(entry, problem);
    }
    this.emitChange();
    if (!problem) this.refreshGit(id).catch(() => undefined);
    return { ...info };
  }

  /** Works out the git worktree and branch of a session from the folder it is in. */
  async refreshGit(id: string): Promise<void> {
    const e = this.entries.get(id);
    // An exited session keeps the git it last had.
    if (!e || e.info.status === 'exited') return;
    const seq = ++e.gitSeq;
    const folder = e.info.liveCwd ?? e.info.cwd;
    let git: SessionGit | null = null;
    try {
      const listing = await (this.deps.gitOf ?? worktreesOf)(folder);
      if (listing) {
        const w = listing.worktrees.find((x) => samePath(x.path, listing.current));
        if (w) git = { worktree: w.path, branch: w.branch, head: w.head, isMain: w.isMain, worktreeCount: listing.worktrees.length };
      }
    } catch {
      git = null;
    }
    if (this.entries.get(id) !== e || e.gitSeq !== seq) return;
    if (sameGit(e.info.git, git)) return;
    e.info.git = git;
    this.emitChange();
  }

  /** Refreshes every running session working in a worktree of the repository containing this folder. */
  async refreshGitIn(worktreeOrRepo: string): Promise<void> {
    let listing: WorktreeListing | null = null;
    try {
      listing = await (this.deps.gitOf ?? worktreesOf)(worktreeOrRepo);
    } catch {
      return;
    }
    if (!listing) return;
    const paths = listing.worktrees.map((w) => w.path);
    const ids = [...this.entries.values()]
      .filter((e) => e.info.status !== 'exited' && e.info.git && paths.some((p) => samePath(p, e.info.git!.worktree)))
      .map((e) => e.info.id);
    await Promise.all(ids.map((id) => this.refreshGit(id)));
  }

  /** The folder the AI tool says it is working in. Only an existing absolute folder counts. */
  setLiveCwd(id: string, cwd: unknown): void {
    const e = this.entries.get(id);
    if (!e || !followsStatus(e.info.kind) || e.info.status === 'exited') return;
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || !isDirectory(cwd)) return;
    const previous = e.info.liveCwd;
    if (previous !== null && samePath(previous, cwd)) return;
    e.info.liveCwd = cwd;
    this.emitChange();
    this.refreshGit(id).catch(() => undefined);
  }

  /** Re-reads the branch of the running sessions from their HEAD files; no git process. */
  refreshHeads(): void {
    const read = this.deps.headOf ?? headOf;
    let changed = false;
    for (const e of this.entries.values()) {
      const git = e.info.git;
      if (!git || e.info.status === 'exited') continue;
      let h: { branch: string | null; head: string } | null = null;
      try {
        h = read(git.worktree);
      } catch {
        h = null;
      }
      if (!h || (h.branch === git.branch && h.head === git.head)) continue;
      e.info.git = { ...git, branch: h.branch, head: h.head };
      changed = true;
    }
    if (changed) this.emitChange();
  }

  private wire(entry: Entry): void {
    const { pty, info } = entry;
    if (!pty) return;
    const generation = entry.generation;
    pty.onOutput((data) => {
      if (entry.generation !== generation) return;
      if (!this.entries.has(info.id)) return;
      const now = this.deps.now();
      for (const cb of this.outputCbs) cb(info.id, data);
      const echo = now - entry.lastInputAt <= ECHO_WINDOW_MS;
      const repaint = now - entry.lastResizeAt <= REPAINT_WINDOW_MS;
      // Only output the program produced on its own shows that it is busy.
      if (echo || repaint) return;
      entry.lastOutputAt = now;
      this.dispatch(entry, { type: 'output', recentInput: entry.lastInputAt > 0 && now - entry.lastInputAt <= ANSWER_WINDOW_MS });
    });
    pty.onExit((code) => {
      // A process replaced by restartIn: the session has moved on to another one.
      if (entry.generation !== generation) return;
      info.exitCode = code;
      cleanupLaunch(info.id);
      // Removed by the user (reported then) or by the server stopping (not a closing at all).
      if (!this.entries.has(info.id)) return;
      entry.exitedAt = this.deps.now();
      this.scheduleGraceEnd(entry);
      this.emitClosed(entry);
      this.dispatch(entry, { type: 'exit' }, true);
    });
  }

  /**
   * A report an AI tool sent through the report script, read by its kind's adapter. False when
   * the session is not running or its adapter reads no reports; a report it does not understand,
   * or one from a process a restart replaced, is accepted and changes nothing.
   */
  report(id: string, raw: unknown): boolean {
    const e = this.entries.get(id);
    const parse = e ? adapterOf(e.info.kind)?.parseReport : undefined;
    if (!e || !parse || e.info.status === 'exited') return false;
    const r: AgentReport | null = parse(raw);
    if (!r || this.isRetiredConversation(id, r.conversationId)) return true;
    if (r.conversationId) this.setConversation(id, r.conversationId);
    if (r.cwd) this.setLiveCwd(id, r.cwd);
    if (r.turnEnd) this.dispatch(e, { type: 'turn-end' });
    return true;
  }

  /**
   * The session list is saved when something changes, and nothing changes when the grace window
   * of an exited session closes. Without this, a server that is then killed (a crash, a power
   * loss) would leave the session in the file for the next start to bring back, however long
   * ago the user ended it. Only a session that is restorable at all (a non-clean exit) needs it.
   */
  private scheduleGraceEnd(entry: Entry): void {
    this.clearGrace(entry);
    if (entry.info.exitCode === 0) return;
    const { id } = entry.info;
    const generation = entry.generation;
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      if (this.entries.get(id) !== entry || entry.generation !== generation || entry.exitedAt === null) return;
      this.emitChange();
    }, RESTORE_GRACE_MS + 1);
    entry.graceTimer.unref?.();
  }

  private clearGrace(entry: Entry): void {
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = null;
  }

  /** Applies an event; announces a change only if the status actually moved (or when forced). */
  private dispatch(entry: Entry, event: StatusEvent, force = false): void {
    const { info } = entry;
    const next = reduce(info.kind, { status: info.status, reason: info.reason }, event);
    const changed = next.status !== info.status || next.reason !== info.reason;
    if (changed) {
      const now = this.deps.now();
      // Silence is measured from the later of "last output" and "work started", so a
      // session that sat quiet for an hour is not flagged the instant it starts working.
      if (next.status === 'working') entry.lastOutputAt = Math.max(entry.lastOutputAt, now);
      const wasBlocked = info.status === 'attention' && info.reason === 'blocked';
      const nowBlocked = next.status === 'attention' && next.reason === 'blocked';
      info.status = next.status;
      info.reason = next.reason;
      info.statusSince = now;
      // A request lasts until its block ends (answered), or the turn or the session does. Going
      // quiet before the menu shows (working ↔ possibly waiting) does not end it: the menu
      // drawing itself is output, and Claude Code may take a while to say the menu is up.
      const turnOver = next.status === 'idle' || next.status === 'exited' || (next.status === 'attention' && next.reason === 'finished');
      if ((wasBlocked && !nowBlocked) || turnOver) info.pending = null;
    }
    if (changed || force) this.emitChange();
  }

  /** The story with this id, if it still exists. */
  storyOf(id: string): Story | undefined {
    return this.story(id);
  }

  private story(id: string): Story | undefined {
    return this.deps.stories?.().find((s) => s.id === id);
  }

  /** Ungroups the sessions of a story that is going away. They keep running. */
  clearStory(storyId: string): void {
    let changed = false;
    for (const e of this.entries.values()) {
      if (e.info.storyId === storyId) {
        e.info.storyId = null;
        changed = true;
      }
    }
    if (changed) this.emitChange();
  }

  update(id: string, patch: { name?: string; color?: string; storyId?: string | null; background?: TerminalBackground | null; font?: TerminalFont | null }): SessionInfo | null {
    const e = this.entries.get(id);
    if (!e) return null;
    // undefined leaves the background alone; null, or one that is not valid, clears it.
    if (patch.background !== undefined) e.info.background = normalizeBackground(patch.background);
    if (patch.font !== undefined) e.info.font = normalizeFont(patch.font);
    // undefined leaves the story as it is; null, or a story that does not exist, ungroups.
    if (patch.storyId !== undefined) e.info.storyId = patch.storyId ? (this.story(patch.storyId)?.id ?? null) : null;
    const name = typeof patch.name === 'string' ? patch.name.trim() : '';
    const color = typeof patch.color === 'string' ? patch.color.trim() : '';
    if (name) {
      // The name at the last decided prompt, kept across renames until the next one: a conversation not held by the state may carry a title under it.
      if (e.named && e.previousName === undefined && name !== e.info.name) e.previousName = e.info.name;
      e.info.name = name;
      e.named = true;
    }
    if (color) {
      e.info.color = color;
      e.coloured = true;
    }
    this.emitChange();
    return { ...e.info };
  }

  /**
   * Conversation id → the session holding it, for the Claude sessions whose Claude Code is still
   * running. One that ended (SessionEnd) in a shell kept open is free to resume elsewhere.
   */
  openConversations(): Map<string, string> {
    const open = new Map<string, string>();
    for (const e of this.entries.values()) {
      if (e.conversationId && e.info.status !== 'exited' && !e.claudeEnded) open.set(e.conversationId, e.info.id);
    }
    return open;
  }

  /**
   * Conversation id → the session it belongs to, for every session not exited, Claude Code
   * running or not: what its costs, read later from the transcript, are counted under.
   */
  heldConversations(): Map<string, string> {
    const held = new Map<string, string>();
    for (const e of this.entries.values()) {
      if (e.conversationId && e.info.status !== 'exited' && e.claudeEnded) held.set(e.conversationId, e.info.id);
    }
    // A session whose Claude Code runs wins over one where it ended on the same conversation.
    for (const [conversationId, id] of this.openConversations()) held.set(conversationId, id);
    return held;
  }

  /** Marks Claude Code ended or running again in a session, telling the page when that changes. */
  private setClaudeEnded(e: Entry, ended: boolean): void {
    if (ended) e.endedAt = this.deps.now();
    if (e.claudeEnded === ended) return;
    e.claudeEnded = ended;
    if (ended) e.info.claudeEnded = true;
    else delete e.info.claudeEnded;
    this.emitChange();
  }

  /**
   * A report arriving within ENDED_GRACE_MS of SessionEnd: a late one from the Claude Code that
   * ended. One naming another conversation (`conversationId`, as reported) comes from a new
   * Claude Code started in the same shell; once that one has reported, only what names the ended
   * conversation is late. A SessionStart naming the ended conversation ends the wait (see hook):
   * a new Claude Code continuing it is then followed at once.
   */
  private lateReport(e: Entry, conversationId: unknown): boolean {
    if (e.endedAt === null || this.deps.now() - e.endedAt >= ENDED_GRACE_MS) return false;
    const named = typeof conversationId === 'string';
    if (!e.claudeEnded) return named && e.endedConversation !== null && conversationId === e.endedConversation;
    return !named || e.endedConversation === null || conversationId === e.endedConversation;
  }

  /**
   * Whether a report comes late from a Claude Code that ended (`name`: the hook, null for a status
   * line; `run`: the run it names, if any). Named by its run, the answer is certain: the run
   * ended, or this is the end of a run after another one has reported since, which says nothing
   * of that one. Named by none, it is guessed from the time and the conversation (see lateReport);
   * a SessionStart or SessionEnd is then never late.
   */
  private late(e: Entry, name: HookName | null, conversationId: unknown, run: unknown): boolean {
    if (isRun(run)) {
      // A process that ended never starts again: its run is alive after all.
      if (name === 'SessionStart') return false;
      const endedAt = e.endedRuns.get(run);
      if (endedAt !== undefined && this.deps.now() - endedAt < ENDED_GRACE_MS) return true;
      return name === 'SessionEnd' && e.run !== null && e.run !== run;
    }
    if (name === 'SessionEnd' || name === 'SessionStart') return false;
    return this.lateReport(e, conversationId);
  }

  private addEndedRun(e: Entry, run: string): void {
    e.endedRuns.delete(run);
    e.endedRuns.set(run, this.deps.now());
    if (e.endedRuns.size > ENDED_RUNS_KEPT) e.endedRuns.delete(e.endedRuns.keys().next().value!);
  }

  /**
   * Whether a report for a live session comes late from a Claude Code that ended there (see
   * late): it says nothing about the session now, and is acknowledged without effect.
   */
  isLateReport(id: string, conversationId?: unknown, run?: unknown, name: HookName | null = null): boolean {
    const e = this.entries.get(id);
    return !!e && e.info.status !== 'exited' && this.late(e, name, conversationId, run);
  }

  /** A run of Claude Code ended (SessionEnd), even late: whatever it still sends is late. */
  noteRunEnded(id: string, run: unknown): void {
    const e = this.entries.get(id);
    if (e && isRun(run)) this.addEndedRun(e, run);
  }

  /** The conversation a session holds, as far as is known. */
  conversationOf(id: string): string | null {
    return this.entries.get(id)?.conversationId ?? null;
  }

  /**
   * A session brought back in WSL found no conversation to continue (the shim says so through
   * the status line): it is a new one, whose figures count from the first report.
   */
  startedFresh(id: string): void {
    const entry = this.entries.get(id);
    if (!entry?.resumeIfPresent || !entry.info.resumed) return;
    entry.info.resumed = false;
    this.emitChange();
  }

  /**
   * The launcher of a session in WSL told Claude Code itself to continue a conversation
   * (`claude --continue`; the shim says so through the status line): the totals it first reports
   * are those of earlier runs, counted already (see UsageStore.record).
   */
  startedContinued(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || !traitsOf(entry.info.kind).conversations || entry.info.resumed || !adapterOf(entry.info.kind)?.inWsl(entry.info.command)) return;
    entry.info.resumed = true;
    this.emitChange();
  }

  /** Whether a report naming this conversation comes from a process restartIn has replaced. */
  isRetiredConversation(id: string, conversationId: unknown): boolean {
    if (typeof conversationId !== 'string') return false;
    return this.entries.get(id)?.retired.has(conversationId) ?? false;
  }

  /**
   * The conversation Claude Code says the session is holding (it changes with /clear or /resume).
   * Called for reports not from a retired conversation: the current process is reporting, so the
   * one it replaced is gone, and a retired conversation it names later (/resume) is its own.
   */
  setConversation(id: string, conversationId: string): void {
    const e = this.entries.get(id);
    if (!e || !traitsOf(e.info.kind).conversations || !CONVERSATION_ID.test(conversationId)) return;
    e.retired.clear();
    if (e.conversationId === conversationId) return;
    e.conversationId = conversationId;
    this.emitChange();
  }

  /**
   * The session title to give the conversation at a prompt (the body of its UserPromptSubmit
   * hook), or null to leave it. Only for a Claude session whose name the user chose; the caller
   * has already left out late and retired reports.
   */
  sessionTitle(id: string, body: unknown): string | null {
    const e = this.entries.get(id);
    if (!e || !this.titled(e)) return null;
    const b = (body ?? {}) as { session_id?: unknown; prompt?: unknown; session_title?: unknown };
    if (typeof b.session_id !== 'string' || !b.session_id) return null;
    const fresh = e.clearedConversation === b.session_id;
    if (fresh) e.clearedConversation = null;
    // A conversation the state does not hold yet may already have a first prompt (the terminal was
    // named mid-way): the title is about that one. Read once, since the state holds it afterwards.
    // In the config folder its launcher sets (CLAUDE_CONFIG_DIR in the profile), else the server's.
    const configDir = e.env.CLAUDE_CONFIG_DIR;
    const firstPrompt = !e.title || e.title.conversationId !== b.session_id ? firstPromptOf(b.session_id, configDir ? join(configDir, 'projects') : undefined) ?? undefined : undefined;
    const { state, emit } = decideTitle(e.title, {
      name: e.info.name,
      previousName: e.previousName,
      conversationId: b.session_id,
      prompt: typeof b.prompt === 'string' ? b.prompt : '',
      firstPrompt,
      current: typeof b.session_title === 'string' ? b.session_title : undefined,
      fresh,
    });
    e.title = state;
    e.previousName = undefined;
    return emit;
  }

  /**
   * A SessionStart the server accepted: after /clear the new conversation carries the title of the
   * one it left, which at its first prompt is ours to replace even when no state remembers that one
   * (a restored terminal).
   */
  noteSessionStart(id: string, body: unknown): void {
    const e = this.entries.get(id);
    if (!e || !this.titled(e)) return;
    const b = (body ?? {}) as { source?: unknown; session_id?: unknown };
    if (b.source === 'clear' && typeof b.session_id === 'string' && b.session_id) e.clearedConversation = b.session_id;
  }

  /**
   * Whether a session gets titles: a live Claude session whose name the user chose. Not Claude Code
   * in WSL, whose hooks reach the server with curl and print nothing (see wslHookScript), or
   * through node, depending on the network mode: it would get titles in one and not the other.
   */
  private titled(e: Entry): boolean {
    return e.info.kind === 'claude' && e.info.status !== 'exited' && e.named && !isBlankName(e.info.name) && !adapterOf(e.info.kind)?.inWsl(e.info.command);
  }

  /** What is needed to start a session like this one again. */
  private describe(e: Entry): RestoreEntry {
    return {
      kind: e.info.kind,
      profileId: e.profileId,
      name: e.info.name,
      color: e.info.color,
      cwd: e.info.cwd,
      command: e.info.command,
      args: e.info.args,
      storyId: e.info.storyId,
      model: e.launchModel,
      conversationId: e.conversationId,
      ...(e.claudeArgs.length > 0 ? { claudeArgs: e.claudeArgs } : {}),
      background: e.info.background,
      font: e.info.font,
      named: e.named,
      coloured: e.coloured,
    };
  }

  /**
   * What would be needed to start the sessions on the board again after a restart: the running
   * ones, and those whose process was killed or failed (exit code other than 0) within
   * RESTORE_GRACE_MS. An installer or a shutdown kills every process before the server stops,
   * and the sessions must still come back. On Windows a killed terminal never reports 0 (taskkill
   * gives 1, Stop-Process -1, closing the console 0xC000013A), while `/exit` or a shell's `exit`
   * gives 0 (or the code typed), so a clean exit is taken as the user closing the session and is
   * not restored. The trade-off: a session ended on purpose with a non-zero code (`exit 1`, a
   * command that failed) within the window still comes back, and on macOS and Linux a process
   * killed by a signal also reports 0, so there only a crash with a code is kept. A session the
   * user removed is no longer in entries, one that ended long ago stays gone, and one that
   * never started is left out as well.
   */
  restorable(): RestoreEntry[] {
    const now = this.deps.now();
    const held = this.heldConversations();
    return [...this.entries.values()]
      .filter(
        (e) =>
          e.info.status !== 'exited' ||
          (e.exitedAt !== null && e.info.exitCode !== 0 && now - e.exitedAt <= RESTORE_GRACE_MS),
      )
      .map((e) => this.describeHolding(e, held));
  }

  /**
   * describe, for a session not exited: where Claude Code ended and the conversation belongs to
   * another session (one running it, or another where it ended too), it is that one's to resume.
   */
  private describeHolding(e: Entry, held = this.heldConversations()): RestoreEntry {
    const entry = this.describe(e);
    if (e.claudeEnded && e.conversationId && held.get(e.conversationId) !== e.info.id) entry.conversationId = null;
    return entry;
  }

  private emitClosed(e: Entry): void {
    const entry = this.describeHolding(e);
    for (const cb of this.closedCbs) cb(entry, e.info.id);
  }

  /**
   * Called when a session that had started comes to an end: its process finished, or the
   * user closed it while it ran. Not called for the sessions the server ends by stopping.
   */
  onClosed(cb: (entry: RestoreEntry, sessionId: string) => void): void {
    this.closedCbs.push(cb);
  }

  /** The model Claude Code says the session is using now (it can change with /model). */
  setModel(id: string, model: string): void {
    const e = this.entries.get(id);
    if (!e || !model || e.info.model === model) return;
    e.info.model = model;
    this.emitChange();
  }

  ack(id: string): SessionInfo | null {
    const e = this.entries.get(id);
    if (!e) return null;
    this.dispatch(e, { type: 'ack' });
    return { ...e.info };
  }

  /**
   * Types a prompt into a Claude session waiting at its prompt: pasted as one piece, then Enter
   * a moment later, as a scheduled run does. Refuses (and types nothing into) a session that is
   * not at its prompt. Enter is pressed only if the same process is still waiting there.
   */
  typePrompt(id: string, prompt: string): 'sent' | 'missing' | 'starting' | PromptRefusal {
    const e = this.entries.get(id);
    if (!e) return 'missing';
    const refusal = promptRefusal(e.info);
    if (refusal) return refusal;
    if (!e.pty) return 'exited';
    // Typed before Claude Code is up, the prompt would be lost while the outcome said "sent".
    if (!e.ready) return 'starting';
    const generation = e.generation;
    this.input(id, pasteOf(prompt));
    setTimeout(() => {
      if (this.entries.get(id) !== e || e.generation !== generation || promptRefusal(e.info)) return;
      this.input(id, '\r');
    }, PROMPT_ENTER_DELAY_MS);
    return 'sent';
  }

  /**
   * `request`: what the hook says the session asks for, if it says (see parseHookRequest).
   * `command`: for a Bash permission, the command exactly as sent (see permissionCommand).
   * `conversationId`: the conversation the hook names (its session_id), if it names one.
   * `run`: the run of Claude Code sending it (SHELLYARD_RUN), if it says.
   */
  hook(id: string, name: HookName, idleReminder: boolean, request: HookRequest | null = null, command: string | null = null, conversationId?: unknown, run?: unknown): boolean {
    const e = this.entries.get(id);
    if (!e || e.info.status === 'exited') return false;
    // Sent by a Claude Code that ended: neither status nor request changes.
    if (this.late(e, name, conversationId, run)) {
      if (name === 'SessionEnd' && isRun(run)) this.addEndedRun(e, run);
      return true;
    }
    if (isRun(run)) {
      if (name === 'SessionEnd') {
        this.addEndedRun(e, run);
        e.run = null;
      } else {
        e.endedRuns.delete(run);
        e.run = run;
      }
    }
    // Named by no run: a Claude Code continuing the ended conversation (its SessionStart) ends the
    // wait, as what names it can no longer be told apart. One holding another conversation leaves
    // it open: the ended one's reports are still late.
    else if (name === 'SessionStart' && typeof conversationId === 'string' && conversationId === e.endedConversation) {
      e.endedAt = null;
      e.endedConversation = null;
    }
    if (name === 'SessionEnd') e.endedConversation = typeof conversationId === 'string' ? conversationId : e.conversationId;
    if (name === 'PreToolUse' && request) e.asked = request;
    else if (name === 'PostToolUse' || name === 'UserPromptSubmit' || name === 'Stop' || name === 'SessionEnd') e.asked = null;
    // Claude Code is gone: until another one draws its screen, nothing typed would reach it, and
    // its conversation may be resumed elsewhere. Any other hook means one runs here again.
    if (name === 'SessionEnd') e.ready = false;
    this.setClaudeEnded(e, name === 'SessionEnd');
    this.dispatch(e, { type: 'hook', name, idleReminder });
    // A request that never blocked the session was settled without the user (another hook,
    // the permission mode): the session has moved on, and the request with it. While blocked,
    // tool events come from subagents and say nothing about the request on screen.
    const blocked = e.info.status === 'attention' && e.info.reason === 'blocked';
    if (e.info.pending && !blocked && name !== 'PermissionRequest' && name !== 'Notification') {
      e.info.pending = null;
      this.emitChange();
    }
    if (this.notePending(e, name, request)) {
      if (name === 'PermissionRequest' && e.info.pending?.kind === 'permission') e.pendingCommand = { requestId: e.info.pending.id, command };
      this.emitChange();
    }
    return true;
  }

  /** A Claude session reported a status line (naming `conversationId`): its main screen is up. */
  noteStatusLine(id: string, conversationId?: unknown, run?: unknown): void {
    const e = this.entries.get(id);
    if (!e || this.late(e, null, conversationId, run)) return;
    if (isRun(run)) {
      e.endedRuns.delete(run);
      e.run = run;
    }
    e.ready = true;
    this.setClaudeEnded(e, false);
  }

  /** The Bash command of the request on screen, as Claude Code sent it; null once it is gone. */
  pendingCommand(id: string, requestId: string): string | null {
    const e = this.entries.get(id);
    if (!e || e.info.pending?.id !== requestId || e.pendingCommand?.requestId !== requestId) return null;
    return e.pendingCommand.command;
  }

  /**
   * Records what a blocked session asks. A permission request names it fully and replaces what
   * was there; a notification only fills in when nothing is known yet, borrowing the question
   * Claude announced. True when the request shown changed.
   */
  private notePending(e: Entry, name: HookName, request: HookRequest | null): boolean {
    const { info } = e;
    if (!request || info.status === 'exited') return false;
    // Known before the menu shows (it may never show); the page offers answers only once the
    // session is blocked on it, and the next tool event clears it if it was settled elsewhere.
    if (name === 'PermissionRequest') {
      // Another request while one is already waiting (a subagent, parallel tool calls): which
      // menu is on screen can no longer be told from here, so neither is answered from outside.
      // The new id turns away clicks meant for the first one.
      if (info.pending) {
        info.pending = { ...info.pending, kind: 'question', id: randomUUID(), message: 'Several requests are waiting: answer them in the terminal.' };
        e.pendingCommand = null;
        return true;
      }
      info.pending = { ...request, id: randomUUID(), since: this.deps.now() };
      return true;
    }
    if (!(info.status === 'attention' && info.reason === 'blocked')) return false;
    if (name !== 'Notification' || info.pending) return false;
    const asked = request.kind === 'question' ? e.asked : null;
    info.pending = { ...request, ...(asked ? { tool: asked.tool, detail: asked.detail } : {}), id: randomUUID(), since: this.deps.now() };
    return true;
  }

  /**
   * Answers a permission request by pressing the key the terminal's menu expects. Only the
   * request still on screen can be answered: once the user has answered it in the terminal, or
   * another request has come, a late click must not type into whatever is there now.
   */
  answer(id: string, requestId: string, choice: PermissionChoice): AnswerOutcome {
    const e = this.entries.get(id);
    if (!e) return 'missing';
    const p = e.info.pending;
    const blocked = e.info.status === 'attention' && e.info.reason === 'blocked';
    // Only a request the user could read in full: one known only from the notification names no command.
    if (!p || p.id !== requestId || p.kind !== 'permission' || !p.detail || !blocked || !e.pty) return 'stale';
    this.input(id, ANSWER_KEYS[choice]);
    return 'answered';
  }

  input(id: string, data: string): void {
    const e = this.entries.get(id);
    if (!e || !e.pty || e.info.status === 'exited') return;
    e.pty.write(data);
    // Focus reports, cursor-position answers and the like pass through, but they are the
    // terminal talking, not the user responding.
    if (isTerminalReport(data)) return;
    e.lastInputAt = this.deps.now();
    this.dispatch(e, { type: 'input' });
  }

  resize(id: string, cols: number, rows: number): void {
    const e = this.entries.get(id);
    if (!e || !e.pty) return;
    e.pty.resize(cols, rows);
    if (e.pty.cols !== e.info.cols || e.pty.rows !== e.info.rows) {
      e.lastResizeAt = this.deps.now();
      e.info.cols = e.pty.cols;
      e.info.rows = e.pty.rows;
      this.emitChange();
    }
  }

  async snapshot(id: string): Promise<Snapshot | null> {
    const e = this.entries.get(id);
    if (!e) return null;
    return e.pty ? e.pty.snapshot() : { data: '', cols: e.info.cols, rows: e.info.rows };
  }

  remove(id: string): boolean {
    const e = this.entries.get(id);
    if (!e) return false;
    // Closed while it was running; one that had already ended was reported when it ended.
    if (e.pty && e.info.status !== 'exited') this.emitClosed(e);
    this.entries.delete(id);
    this.clearGrace(e);
    this.stop(e);
    cleanupLaunch(id);
    this.emitChange();
    return true;
  }

  /** Flags working sessions whose terminal has gone quiet: they are probably waiting. */
  tick(): void {
    const now = this.deps.now();
    const silenceMs = this.deps.config().silenceMs;
    for (const e of this.entries.values()) {
      if (e.info.status === 'working' && now - e.lastOutputAt >= silenceMs) this.dispatch(e, { type: 'silence' });
    }
  }

  onChange(cb: (sessions: SessionInfo[]) => void): void {
    this.changeCbs.push(cb);
  }

  onOutput(cb: (id: string, data: string) => void): void {
    this.outputCbs.push(cb);
  }

  shutdown(): void {
    for (const [id, e] of [...this.entries]) {
      this.entries.delete(id);
      this.clearGrace(e);
      e.pty?.kill();
      e.pty?.dispose();
      cleanupLaunch(id);
    }
  }

  private emitChange(): void {
    const sessions = this.list();
    for (const cb of this.changeCbs) cb(sessions);
  }
}

/** A run of Claude Code as reported (see Entry.run): short, of safe characters only. */
export function isRun(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v);
}
