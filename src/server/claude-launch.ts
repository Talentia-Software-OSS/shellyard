import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK_NAMES, type HookName, type PendingRequest } from '../shared/types.js';
import { hookPingProof } from './auth.js';
import { runDir } from './config.js';
import { mergeWslenv, shellQuote, WSL_VARIABLES, wslClaudeArgs, wslClaudeWrapper, wslHookScript, wslShimScript, wslStatusScript } from './wsl.js';

export interface ClaudeLaunchInput {
  sessionId: string;
  port: number;
  hookToken: string;
  model: string | null;
  hookScriptPath: string;
  statusScriptPath: string;
  extraArgs: string[];
  /**
   * Arguments for Claude Code of ShellYard's own (a schedule's `--permission-mode`), never the
   * launcher's: after the launcher's, so that they win. In WSL, where extraArgs are wsl.exe's,
   * they go into the shim, for the first start only.
   */
  claudeArgs?: string[];
  /** A saved conversation to continue; without it a new one is started under sessionId. */
  resumeId?: string | null;
  /** The id of a new conversation; defaults to sessionId. The settings file and hooks still use sessionId. */
  conversationId?: string;
  /**
   * Claude Code runs inside WSL, started by the wsl.exe command line in extraArgs (see wsl.ts).
   * `wslenv` is the WSLENV the session would otherwise get. `resumeIfPresent` continues the
   * conversation if its transcript exists in Linux, else starts it: a session brought back
   * after a restart, whose transcript only Linux can look for.
   */
  wsl?: { wslenv: string | undefined; resumeIfPresent?: boolean };
}

export interface ClaudeLaunchOutput {
  args: string[];
  env: Record<string, string>;
  settingsPath: string;
}

function settingsPathFor(sessionId: string): string {
  return join(runDir(), `${sessionId}.settings.json`);
}

function shimPathFor(sessionId: string): string {
  return join(runDir(), `${sessionId}.wsl.sh`);
}

function wslHookPathFor(sessionId: string): string {
  return join(runDir(), `${sessionId}.wsl-hook.sh`);
}

function wslStatusPathFor(sessionId: string): string {
  return join(runDir(), `${sessionId}.wsl-status.sh`);
}

/** The folder first on PATH in a session in WSL, holding ShellYard's own `claude`. */
function wslBinFor(sessionId: string): string {
  return join(runDir(), `${sessionId}.wsl-bin`);
}

/** Thrown when a Claude session's command line cannot be prepared; the message says why. */
export class ClaudeLaunchError extends Error {}

/**
 * Builds what a Claude Code session needs to report its state to ShellYard. The hooks go in a
 * settings file of ShellYard's own, passed with --settings, so the user's Claude settings are
 * never modified; Claude Code adds these hooks to whatever the user already has.
 */
export function prepareClaudeLaunch(i: ClaudeLaunchInput): ClaudeLaunchOutput {
  if (i.wsl) return prepareWslLaunch(i, i.wsl);
  const settingsPath = settingsPathFor(i.sessionId);
  // The Node running ShellYard, by full path: "node" on PATH may be another version or absent.
  const run = (script: string): string => `"${process.execPath}" "${script}"`;
  writeSettings(settingsPath, () => run(i.hookScriptPath), run(i.statusScriptPath));

  return {
    settingsPath,
    args: [
      '--settings',
      settingsPath,
      ...(i.resumeId ? ['--resume', i.resumeId] : ['--session-id', i.conversationId ?? i.sessionId]),
      ...(i.model ? ['--model', i.model] : []),
      ...withOwnArgs(i.extraArgs, i.claudeArgs ?? []),
    ],
    env: {
      SHELLYARD_SESSION_ID: i.sessionId,
      SHELLYARD_PORT: String(i.port),
      SHELLYARD_HOOK_TOKEN: i.hookToken,
      // This run of Claude Code, named in its reports (see SessionManager.late). In WSL the shim
      // names each start in the shell itself.
      SHELLYARD_RUN: randomUUID(),
    },
  };
}

/**
 * The launcher's arguments with ShellYard's own after its options, so that they win, but before a
 * `--` of the launcher's: what follows it is the prompt, where they would be read as words of it.
 */
export function withOwnArgs(launcher: string[], own: string[]): string[] {
  const end = launcher.indexOf('--');
  return end < 0 ? [...launcher, ...own] : [...launcher.slice(0, end), ...own, ...launcher.slice(end)];
}

/**
 * The settings file: every hook, and the status line. Claude Code hands its status payload
 * (plan limits, cost, tokens, model) to the status-line command, which forwards it to ShellYard
 * and then prints what the user's own status line prints.
 */
function writeSettings(settingsPath: string, hookCommand: (name: HookName) => string, statusCommand: string): void {
  const hooks: Record<string, unknown> = {};
  for (const name of HOOK_NAMES) hooks[name] = [{ hooks: [{ type: 'command', command: hookCommand(name) }] }];
  const statusLine = { type: 'command', command: statusCommand };
  writeFileSync(settingsPath, JSON.stringify({ hooks, statusLine }, null, 2));
}

/**
 * Claude Code inside WSL (see wsl.ts). Its hooks and status line run in Linux, under sh, through
 * small scripts of ShellYard's: they start the Windows Node through interop (its path translated
 * by WSL into SHELLYARD_NODE), with the scripts named by their Windows paths, which that Node
 * reads; the hooks whose answer is not read go with curl instead where Linux reaches the server
 * (see wslHookScript). The arguments go into the shim, not the command line, and the variables
 * cross into Linux and back through WSLENV. No file written here holds the hook token: files on
 * Windows drives are readable by every user in Linux.
 */
function prepareWslLaunch(i: ClaudeLaunchInput, wsl: NonNullable<ClaudeLaunchInput['wsl']>): ClaudeLaunchOutput {
  const rewritten = wslClaudeArgs(i.extraArgs);
  if ('error' in rewritten) throw new ClaudeLaunchError(rewritten.error);
  const settingsPath = settingsPathFor(i.sessionId);
  const node = `"$SHELLYARD_NODE" ${shellQuote(i.hookScriptPath)}`;
  writeSettings(settingsPath, (name) => (name === 'PermissionRequest' ? node : 'sh "$SHELLYARD_WSL_HOOK"'), 'sh "$SHELLYARD_WSL_STATUS"');
  const hookPath = wslHookPathFor(i.sessionId);
  writeFileSync(hookPath, wslHookScript({ hookScript: i.hookScriptPath, url: `http://127.0.0.1:${i.port}/api/hooks/${encodeURIComponent(i.sessionId)}` }));
  const statusPath = wslStatusPathFor(i.sessionId);
  writeFileSync(statusPath, wslStatusScript(i.statusScriptPath));
  // Emptied first: what a run before this one left there (its first start) is not this one's.
  const bin = wslBinFor(i.sessionId);
  rmSync(bin, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude'), wslClaudeWrapper(), { mode: 0o755 });
  const shimPath = shimPathFor(i.sessionId);
  const conversationId = i.resumeId ?? i.conversationId ?? i.sessionId;
  const resume = i.resumeId ? 'always' : wsl.resumeIfPresent ? 'if-present' : 'never';
  writeFileSync(shimPath, wslShimScript({ conversationId, resume, model: i.model, extra: i.claudeArgs ?? [] }));
  const ping = randomBytes(16).toString('hex');
  return {
    settingsPath,
    args: rewritten.args,
    env: {
      SHELLYARD_SESSION_ID: i.sessionId,
      SHELLYARD_PORT: String(i.port),
      SHELLYARD_HOOK_TOKEN: i.hookToken,
      SHELLYARD_HOOK_PING: ping,
      SHELLYARD_HOOK_PROOF: hookPingProof(i.hookToken, ping),
      SHELLYARD_WSL_SH: shimPath,
      SHELLYARD_WSL_HOOK: hookPath,
      SHELLYARD_WSL_STATUS: statusPath,
      SHELLYARD_WSL_BIN: bin,
      SHELLYARD_CLAUDE_SETTINGS: settingsPath,
      SHELLYARD_NODE: process.execPath,
      WSLENV: mergeWslenv(wsl.wslenv, WSL_VARIABLES),
    },
  };
}

export function cleanupClaudeLaunch(sessionId: string): void {
  for (const path of [settingsPathFor(sessionId), shimPathFor(sessionId), wslHookPathFor(sessionId), wslStatusPathFor(sessionId), wslBinFor(sessionId)]) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // A leftover settings file is harmless.
    }
  }
}

function isHookName(v: unknown): v is HookName {
  return typeof v === 'string' && (HOOK_NAMES as readonly string[]).includes(v);
}

/**
 * Reads a hook payload. A notification counts as an idle reminder ("Claude is waiting for
 * your input", sent after a while of inactivity) only when it clearly is one; anything
 * that cannot be classified is treated as a real request for the user.
 */
export function parseHookBody(body: unknown): { name: HookName; idleReminder: boolean; ignore?: true } | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (!isHookName(b.hook_event_name)) return null;
  // /clear and /resume end one conversation and go on with another in the same Claude Code:
  // only a real exit (the shell around it may stay) changes what the session is.
  if (b.hook_event_name === 'SessionEnd' && (b.reason === 'clear' || b.reason === 'resume')) return { name: 'SessionEnd', idleReminder: false, ignore: true };
  let idleReminder = false;
  if (b.hook_event_name === 'Notification') {
    if (typeof b.notification_type === 'string') idleReminder = b.notification_type === 'idle_prompt';
    else idleReminder = typeof b.message === 'string' && /waiting for your input/i.test(b.message);
  }
  return { name: b.hook_event_name, idleReminder };
}

/** What a hook says the session is asking for; the id and the time are the manager's. */
export type HookRequest = Omit<PendingRequest, 'id' | 'since'>;

const DETAIL_MAX = 500;

/** Text fit to show: one piece, no control characters, at most DETAIL_MAX characters. */
function clean(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = v.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
  if (!text) return null;
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text;
}

/**
 * The one thing a tool would act on (the command, the file, the address; else its input in
 * short) as shown, and whether what is shown is all of it: nothing cut off, nothing removed.
 */
function detailWithCompleteness(tool: string | null, input: unknown): { text: string | null; complete: boolean } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { text: null, complete: false };
  const i = input as Record<string, unknown>;
  let raw: unknown;
  const key = ['command', 'file_path', 'notebook_path', 'url', 'query', 'pattern', 'path'].find((k) => k in i);
  if (key) raw = i[key];
  else if (tool !== 'Bash') {
    try {
      raw = JSON.stringify(i);
    } catch {
      raw = undefined;
    }
  }
  const text = clean(raw);
  return { text, complete: typeof raw === 'string' && text !== null && text === raw.trim() };
}

/** The first question of an AskUserQuestion input, fit to show. */
function firstQuestion(input: unknown): string | null {
  const questions = (input as { questions?: unknown } | null)?.questions;
  return clean(Array.isArray(questions) ? (questions[0] as { question?: unknown } | undefined)?.question : undefined);
}

/** Tools whose permission menu opens on "Yes" (allow once) and is refused with Escape. */
const PLAIN_YES_TOOLS = new Set(['Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch']);

/**
 * Whether Enter on the menu of this tool means "allow once" and nothing more. MCP tools ask the
 * same way. Anything else (plan approval, questions, tools ShellYard does not know) is not
 * answered by pressing keys blind.
 */
export function plainYesMenu(tool: string | null): boolean {
  if (!tool) return false;
  return PLAIN_YES_TOOLS.has(tool) || /^mcp__[\w-]+__[\w-]+$/.test(tool);
}

/**
 * The Bash command of a permission request exactly as Claude Code sent it: what an area rule is
 * checked against and made from. Never shown as is (see parseHookRequest for that).
 */
export function permissionCommand(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.hook_event_name !== 'PermissionRequest' || b.tool_name !== 'Bash') return null;
  const command = (b.tool_input as { command?: unknown } | null)?.command;
  return typeof command === 'string' ? command : null;
}

/**
 * Reads what a blocked session asks, from the hooks that say it: a permission request (with
 * the tool and its input), a notification (its message; the idle reminder asks nothing), or a
 * question Claude is about to put (PreToolUse of AskUserQuestion). Null for anything else.
 */
export function parseHookRequest(body: unknown): HookRequest | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const tool = typeof b.tool_name === 'string' ? clean(b.tool_name) : null;
  switch (b.hook_event_name) {
    case 'PermissionRequest': {
      // Only a menu that opens on a plain "Yes" can be answered from outside: anything else
      // (ExitPlanMode, AskUserQuestion, a tool we do not know) is shown as a question.
      if (tool === 'AskUserQuestion') return { kind: 'question', tool, detail: firstQuestion(b.tool_input), message: null };
      const { text, complete } = detailWithCompleteness(tool, b.tool_input);
      // Allowing from outside is offered only for what the user can read in full: a request cut
      // short, or with characters that cannot be shown, is answered in the terminal.
      if (plainYesMenu(tool) && !complete) return { kind: 'question', tool, detail: text, message: 'The full request does not fit here: answer it in the terminal.' };
      return { kind: plainYesMenu(tool) ? 'permission' : 'question', tool, detail: text, message: null };
    }
    case 'Notification': {
      if (parseHookBody(b)?.idleReminder) return null;
      const message = clean(b.message);
      if (b.notification_type === 'permission_prompt' || (message !== null && /permission/i.test(message))) {
        const named = message ? /permission to use ([\w.-]+)/i.exec(message) : null;
        const namedTool = named ? named[1]! : null;
        return { kind: plainYesMenu(namedTool) ? 'permission' : 'question', tool: namedTool, detail: null, message };
      }
      return { kind: 'question', tool: null, detail: null, message };
    }
    case 'PreToolUse':
      if (tool !== 'AskUserQuestion') return null;
      return { kind: 'question', tool, detail: firstQuestion(b.tool_input), message: null };
    default:
      return null;
  }
}

/**
 * Environment variables that mark a process as running inside another Claude Code session.
 * If ShellYard itself was started from a Claude Code terminal they would leak into every session
 * it hosts, and Claude Code then treats those as child sessions (for one thing, it stops
 * saving their transcripts).
 */
export function withoutClaudeSessionMarkers(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (/^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|SESSION_ATTENDED|MESSAGING_SOCKET|MESSAGING_TOKEN|ENTRYPOINT|EXECPATH))$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}
