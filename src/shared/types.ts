import type { SessionKind } from './agents.js';

export type { SessionKind };
export type Status = 'idle' | 'working' | 'attention' | 'running' | 'exited';
export type Reason = 'blocked' | 'finished' | 'maybe-waiting' | null;
export type HookName = 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Notification' | 'Stop' | 'PermissionRequest' | 'SessionStart' | 'SessionEnd';

export const HOOK_NAMES: readonly HookName[] = [
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Notification',
  'Stop',
  'PermissionRequest',
  'SessionStart',
  'SessionEnd',
];

/**
 * What a blocked session is asking. A permission names the tool and what it would act on
 * (the command, the file); a question carries Claude Code's message or the question itself.
 * Any part may be missing: older Claude Code versions say only that they wait.
 */
export interface PendingRequest {
  /** New for every request, so that an answer meant for an earlier one is refused. */
  id: string;
  kind: 'permission' | 'question';
  tool: string | null;
  detail: string | null;
  message: string | null;
  since: number;
}

/**
 * How the user answers a permission from outside the terminal. "area" allows it once and adds
 * a rule, so that the sessions of the same area run such commands without asking again.
 */
export type PermissionChoice = 'once' | 'deny' | 'area';

/** A state on the timeline: "needs" blocked on the user, "maybe" possibly waiting. */
export type FlowState = 'needs' | 'maybe' | 'working' | 'finished' | 'idle';

export interface FlowSegment {
  state: FlowState;
  from: number;
  /** Null while it lasts. */
  to: number | null;
}

/** How the day went for the user: what waited on them, and how fast they answered. */
export interface FlowDay {
  /** Time Claude sessions spent blocked on the user (permission or question). */
  blockedMs: number;
  /** How long the user took to answer each block that ended in an answer. */
  medianAnswerMs: number | null;
  answers: number;
  /** How many sessions worked at once, on average, while any did. */
  parallel: number | null;
}

export interface FlowSummary {
  today: FlowDay;
  /** The average of the previous seven days that had any activity; null when there were none. */
  previous: { blockedMs: number; medianAnswerMs: number | null } | null;
  /** The last hour, per Claude session, oldest segment first. */
  timeline: { from: number; to: number; sessions: Array<{ id: string; name: string; segments: FlowSegment[] }> };
}

/** A Bash command the sessions of an area may run without asking (see shared/rules.ts). */
export interface AreaRule {
  id: string;
  storyId: string;
  /** Words of a command, "*" last for any further arguments: "dotnet test *". */
  pattern: string;
  enabled: boolean;
  createdAt: number;
  /** How many requests it answered in the last 7 days: interruptions avoided. */
  weekHits: number;
}

/**
 * What is behind the text of a terminal: a colour, or an uploaded image (by the name ShellYard
 * stored it under) with a dark veil over it, 0 for none to nearly 1 for almost black.
 */
export interface TerminalBackground {
  color: string | null;
  image: string | null;
  veil: number;
}

/** The font of a terminal. A null part is left to the default (Cascadia Mono, 13). */
export interface TerminalFont {
  family: string | null;
  /** In pixels. */
  size: number | null;
}

/** A named group of sessions, typically one piece of work. An empty string means "not set". */
export interface Story {
  id: string;
  name: string;
  ticket: string;
  cwd: string;
  color: string;
  /** Id of an uploaded sound played for this area; '' means none. */
  sound: string;
}

/** An uploaded sound; id is '<uuid>.<ext>'. */
export interface SoundFile {
  id: string;
  name: string;
  /** The part of the file that plays, in seconds: from start, to end (null: the end of the file). */
  start: number;
  end: number | null;
}

/** Which sound plays for each event; null means the chime. */
export interface SoundSettings {
  blocked: string | null;
  finished: string | null;
  maybeWaiting: string | null;
}

export interface SoundLibrary {
  sounds: SoundFile[];
  settings: SoundSettings;
}

export interface SessionInfo {
  id: string;
  kind: SessionKind;
  storyId: string | null;
  name: string;
  color: string;
  cwd: string;
  command: string;
  args: string[];
  model: string | null;
  status: Status;
  reason: Reason;
  statusSince: number;
  cols: number;
  rows: number;
  exitCode: number | null;
  error: string | null;
  /** True when the session continues a Claude Code conversation that already existed. */
  resumed: boolean;
  /** Null: the terminal follows the theme. */
  background: TerminalBackground | null;
  /** The font and text size chosen for this terminal; null: the default. */
  font: TerminalFont | null;
  /** The git worktree the session works in; null outside a repository or before git answered. */
  git: SessionGit | null;
  /** For a Claude session, the folder Claude reports it is working in now. */
  liveCwd: string | null;
  /** While the session is blocked: what it asks, as far as Claude Code said. */
  pending: PendingRequest | null;
  /**
   * Set when Claude Code ended (SessionEnd) in a process that runs on, such as `claude; exec bash`:
   * its conversation is free to resume elsewhere. Absent while Claude Code runs.
   */
  claudeEnded?: true;
}

export interface SessionGit {
  worktree: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  worktreeCount: number;
}

/** A Claude Code conversation saved on disk, which can be continued in a new session. */
export interface Conversation {
  id: string;
  cwd: string;
  title: string;
  /** Set when the title is a custom one (given by the user or a hook), not an AI-made title or the first prompt: the title as written, uncut (`title` is cut for the list). */
  customTitle?: string;
  updatedAt: number;
  /** The WSL distribution the conversation was held in (its folder is then a Linux one). */
  wsl?: string;
  /**
   * For a conversation in WSL, the folder of the Claude Code configuration holding it, in Linux
   * (e.g. /home/u/.claude-work): one other than ~/.claude was a CLAUDE_CONFIG_DIR of the user's.
   */
  wslConfigDir?: string;
}

/** A session that ended or was closed, and can be opened again in its area. */
export interface ClosedSession {
  id: string;
  /** The session it came from. */
  sessionId: string;
  closedAt: number;
  kind: SessionKind;
  name: string;
  color: string;
  cwd: string;
  storyId: string | null;
  /** True if reopening continues a Claude Code conversation; false if it starts afresh. */
  resumes: boolean;
}

export interface ConversationItem extends Conversation {
  /** The session in which this conversation is open here, if it is. */
  openIn: string | null;
}

export interface Profile {
  id: string;
  name: string;
  kind: SessionKind;
  command: string;
  args: string[];
  cwd: string;
  color: string;
  env: Record<string, string>;
  model: string | null;
  /** The background its sessions start with; absent or null: the theme's. */
  background?: TerminalBackground | null;
  /** The font and text size its sessions start with; absent or null: the default. */
  font?: TerminalFont | null;
}

export interface CreateSessionRequest {
  profileId?: string;
  kind?: SessionKind;
  command?: string;
  args?: string[];
  name?: string;
  cwd?: string;
  color?: string;
  model?: string | null;
  storyId?: string | null;
  /** The id of a saved Claude Code conversation to continue. */
  resume?: string;
  /** The WSL distribution the page listed that conversation in, if any: the one place to look. */
  resumeWsl?: string;
  /** Overrides the profile's background; null asks for the theme's. */
  background?: TerminalBackground | null;
  /** Overrides the profile's font; null asks for the default. */
  font?: TerminalFont | null;
  /** Set when a session is brought back: whether the user chose the name and colour (else the launcher's). */
  named?: boolean;
  coloured?: boolean;
}

export interface Meta {
  profiles: Profile[];
  models: string[];
  /** Ids of the profiles kept in the config file: the user's own, and changed built-ins. */
  saved: string[];
}

/** An image embedded in a launchers file, so that a launcher keeps its picture on another machine. */
export interface EmbeddedImage {
  type: string;
  /** The bytes of the image, in base64. */
  data: string;
}

/** The file the launchers are exported to and imported from. */
export interface LaunchersDocument {
  app: 'shellyard';
  kind: 'launchers';
  version: 1;
  /** When it was made, as an ISO date. */
  exportedAt: string;
  /** The saved launchers: the user's own, and changed built-ins. */
  launchers: Profile[];
  /** Their ids in the order they were shown. */
  order: string[];
  /** The background images the launchers use, by the name they refer to them with. */
  images: Record<string, EmbeddedImage>;
}

/** 'merge' keeps a launcher that already exists; 'replace' puts the imported one in its place. */
export type LaunchersImportMode = 'merge' | 'replace';

export interface LaunchersImportResult {
  added: number;
  replaced: number;
  /** Launchers that already existed and were kept as they were. */
  skipped: number;
  /** Entries of the file that were not launchers ShellYard can use. */
  invalid: number;
}

export interface FolderListing {
  path: string;
  parent: string | null;
  folders: Array<{ name: string; path: string }>;
  roots: string[];
}

/** How much of a usage limit is used, and when it resets (milliseconds since the epoch). */
export interface LimitReading {
  usedPercentage: number;
  resetsAt: number;
}

/** One of the limits a provider reports, such as the 5-hour window of a Claude plan. */
export interface UsageLimit {
  key: string;
  /** "5-hour limit". */
  label: string;
  /** "5-hour", where space is short. */
  short: string;
  /** Shown largest: the limit the user runs into first. */
  hero: boolean;
  /** Shown only where the provider's own limits are looked into, and only while it has a reading. */
  optional?: boolean;
  reading: LimitReading | null;
}

export interface UsageLine {
  key: string;
  label: string;
  tokensIn: number;
  tokensOut: number;
  /** What the provider estimates this would cost at API prices; null when it reports no cost. */
  costUsd: number | null;
}

export interface UsagePeriod {
  /** Null when the provider reports no cost: "not reported", never 0. */
  costUsd: number | null;
  tokensIn: number;
  tokensOut: number;
  byModel: UsageLine[];
  byStory: UsageLine[];
  /**
   * The part of the above that Claude Code running inside WSL accounts for; absent when there
   * is none in the period. The rest is Claude Code on the machine itself.
   */
  wsl?: { costUsd: number | null; byModel: UsageLine[]; byStory: UsageLine[] };
}

/** The limits of one account of a provider, as its sessions last reported them. */
export interface AccountLimits {
  /** Opaque and stable: the same account read from another config folder has the same key. */
  key: string;
  /** The organisation, or the email address shortened; never more than the page needs. */
  label: string;
  /**
   * The provider's limits, in its order. An optional limit (Claude's Fable weekly one) is
   * listed only while there is a reading of it: Claude Code's status line does not send it
   * today (its /usage screen and SDK usage reply do), so it is ready for when it does.
   */
  limits: UsageLimit[];
  readAt: number | null;
}

/** What one provider (one AI tool) reported on this machine. */
export interface ProviderUsage {
  id: string;
  /** "Claude Code". */
  label: string;
  /** False: the provider reports no cost, and every cost of it is null. */
  reportsCost: boolean;
  /** Where its figures come from, in a sentence or two. */
  about: string;
  /** Whether it was used on this machine in the last 30 days, or has reported a limit. */
  seen: boolean;
  /**
   * Its limits as of the account read last (the only one for a provider without accounts); the
   * ones it declares, with no reading when none was taken. Optional limits are left out
   * while they have no reading.
   */
  limits: UsageLimit[];
  /** When those limits were last read. */
  limitsReadAt: number | null;
  /**
   * For a provider whose limits belong to accounts (Claude plans): the limits of each account,
   * most recently read first. Accounts are never mixed: each session's readings go to the
   * account it is logged in to. Empty for a provider without accounts.
   */
  accounts: AccountLimits[];
  /** The account each running session of this provider reported with, by session id. */
  sessionAccounts: Record<string, string>;
  /** Today, the last 7 days and the last 30 days, each including today. */
  today: UsagePeriod;
  week: UsagePeriod;
  month: UsagePeriod;
}

/** Figures of every provider seen, totalled only where they compare. Limits are never combined. */
export interface CombinedPeriod {
  tokensIn: number;
  tokensOut: number;
  /** Over the providers that report a cost (`costScope`); null if none does. */
  costUsd: number | null;
  /** One line per provider seen. */
  byProvider: UsageLine[];
  /** Tokens of every provider; cost of those in `costScope` only. */
  byStory: UsageLine[];
}

export interface UsageSummary {
  /** Every provider ShellYard can read, seen or not; the first is the main one. */
  providers: ProviderUsage[];
  all: {
    /** Labels of the providers whose tokens are totalled. */
    scope: string[];
    /** Labels of the providers whose cost is totalled. */
    costScope: string[];
    today: CombinedPeriod;
    week: CombinedPeriod;
    month: CombinedPeriod;
  };
}

export type ClientMessage =
  | { t: 'attach'; id: string; cols: number; rows: number }
  | { t: 'detach'; id: string }
  | { t: 'input'; id: string; data: string }
  | { t: 'resize'; id: string; cols: number; rows: number };

/** When a schedule runs. Times are the local time of the machine ShellYard runs on. */
export type ScheduleWhen =
  | { kind: 'once'; at: number }
  /** `time` is "HH:MM"; `days` are weekdays, 0 for Sunday to 6 for Saturday. */
  | { kind: 'weekly'; time: string; days: number[] }
  | { kind: 'interval'; minutes: number }
  /** Five fields: minute, hour, day of month, month, weekday. */
  | { kind: 'cron'; expr: string };

/**
 * How a scheduled session asks before acting. "default" passes nothing, so Claude Code uses
 * the mode it is set up with. The modes that never ask are deliberately not offered.
 */
export const SCHEDULE_PERMISSION_MODES = ['default', 'manual', 'acceptEdits', 'auto', 'plan'] as const;
export type SchedulePermissionMode = (typeof SCHEDULE_PERMISSION_MODES)[number];

/**
 * started: the session is open and the prompt is on its way; delivered: Claude Code took the
 * prompt; undelivered: the session is open but the prompt did not get in; failed: no session
 * could be started; skipped: the run did not happen.
 */
export type ScheduleOutcome = 'started' | 'delivered' | 'undelivered' | 'failed' | 'skipped';

export interface ScheduleRun {
  at: number;
  outcome: ScheduleOutcome;
  detail: string | null;
  sessionId: string | null;
  /** True for a run asked for by hand. */
  manual: boolean;
  /**
   * When the run ended, for a run that ended while ShellYard followed it ('turn' or 'session');
   * null otherwise. With `at`, how long the run took.
   */
  finishedAt: number | null;
  /** How the run ended (see RunEnd); null while it runs, or when it never had a session at work. */
  endedBy: RunEnd | null;
  /** Claude Code's estimate of what the run's session cost until it finished; null when unknown. */
  costUsd: number | null;
  /** How long the run waited on the user (a permission or a question), in all. */
  blockedMs: number;
  /** Since when it waits on the user now; null when it does not. */
  blockedSince: number | null;
  /**
   * When its wait of now was found longer than the schedules allow (SCHEDULE_STUCK_AFTER_MS);
   * null when it does not wait, or not that long yet. Each wait is reported on its own.
   */
  stuckAt: number | null;
}

/**
 * How a scheduled run ended. 'turn': Claude Code finished its turn after the prompt. 'session':
 * the session ended or was closed before that. 'restart': ShellYard stopped while it ran; a
 * session comes back as a new one, so the run could not be followed further. 'unknown': it was
 * saved before ShellYard followed runs.
 */
export type RunEnd = 'turn' | 'session' | 'restart' | 'unknown';

/** How long a scheduled run may wait on the user before it is reported as stuck. */
export const SCHEDULE_STUCK_AFTER_MS = 10 * 60 * 1000;

/** A prompt given to a new Claude Code session at set times. */
export interface Schedule {
  id: string;
  name: string;
  prompt: string;
  profileId: string;
  /**
   * What the launcher ran when the schedule was last saved (a digest of its kind, command,
   * arguments and environment). A run whose launcher has changed since is refused: nobody is
   * at the screen to see that it now starts something else. Null: no such launcher then.
   */
  launcher: string | null;
  /** Null: the profile's own model. */
  model: string | null;
  /** Empty: the folder of the area, or else of the profile. */
  cwd: string;
  storyId: string | null;
  when: ScheduleWhen;
  enabled: boolean;
  /** Whether a run missed while ShellYard was not running is made up for at the next start. */
  catchUp: boolean;
  permissionMode: SchedulePermissionMode;
  createdAt: number;
  /** Null when it will not run again by itself. */
  nextRunAt: number | null;
  /** Newest first. */
  runs: ScheduleRun[];
}

/** Where an error happened: in the server, in the page, or while ShellYard was starting. */
export type ErrorSource = 'server' | 'page' | 'startup';

/** An unexpected error, written to a file of its own so that it can be read or sent on. */
export interface ErrorReport {
  id: string;
  source: ErrorSource;
  /** The first line of the error, with secrets taken out. */
  message: string;
  /** What was being done: an API route, a background task, the page's address. */
  context: string | null;
  /** The full path of the report file. */
  file: string;
  at: number;
  /** The same error happened this many times in this run; the file says when. */
  count: number;
  lastAt: number;
  /** True once the user has closed its notice. */
  seen: boolean;
}

export type ServerMessage =
  | { t: 'sessions'; sessions: SessionInfo[] }
  | { t: 'schedules'; schedules: Schedule[] }
  | { t: 'stories'; stories: Story[] }
  | { t: 'rules'; rules: AreaRule[] }
  | { t: 'closed'; closed: ClosedSession[] }
  | { t: 'usage'; usage: UsageSummary }
  /** Bytes printed in the last second, per session; sessions printing nothing are absent. */
  | { t: 'activity'; rates: Record<string, number> }
  /** The errors of this run, newest first. */
  | { t: 'errors'; errors: ErrorReport[] }
  /** The uncommitted changes of the worktrees sessions work in; a worktree without any is absent. */
  | { t: 'changes'; changes: ChangeSummary[] }
  /** The screen of a session, and the size it was taken at. */
  | { t: 'snapshot'; id: string; data: string; cols: number; rows: number }
  | { t: 'output'; id: string; data: string }
  /** The session has this size from this point of its output on. */
  | { t: 'size'; id: string; cols: number; rows: number };

export interface Worktree {
  path: string;
  /** Null when the worktree is detached. */
  branch: string | null;
  /** The checked-out commit, shortened to 7 characters. */
  head: string;
  isMain: boolean;
  locked: boolean;
  prunable: boolean;
  /** The entry of a bare repository: no files checked out, nothing to work in. */
  bare: boolean;
}

/**
 * How git sees a file that differs from the last commit. A rename shows as the old path deleted
 * and the new one added; "conflicted" is a file left by a merge that is not resolved.
 */
export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'typechange' | 'conflicted';

/** A file of a worktree that is not as the last commit has it. */
export interface ChangedFile {
  /** Relative to the top of the worktree, with forward slashes. */
  path: string;
  status: ChangeStatus;
  /** Lines added and removed; null for a binary file, or one too large to count. */
  added: number | null;
  removed: number | null;
}

/** The uncommitted changes of a worktree: everything not as the last commit has it. */
export interface WorktreeChanges {
  worktree: string;
  files: ChangedFile[];
  added: number;
  removed: number;
  /** True when there were more files than are listed. */
  truncated: boolean;
}

/** The changes of a worktree in figures, for the badge of the sessions working in it. */
export interface ChangeSummary {
  worktree: string;
  files: number;
  added: number;
  removed: number;
}

/** What changed in one file, as a unified diff against the last commit. */
export interface FileDiff {
  path: string;
  status: ChangeStatus;
  binary: boolean;
  /** True when the diff is too long to show; `diff` is then empty. */
  tooLarge: boolean;
  diff: string;
}

/** A branch of a remote as the repository last fetched it: `ref` is "origin/feature/x". */
export interface RemoteBranch {
  remote: string;
  name: string;
  ref: string;
}

export interface WorktreeListing {
  /** The worktree the asked folder belongs to. */
  current: string;
  worktrees: Worktree[];
}
