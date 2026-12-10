import type { SessionKind } from '../shared/agents.js';
import { ClaudeLaunchError, cleanupClaudeLaunch, prepareClaudeLaunch } from './claude-launch.js';
import { isWslCommand, wslResumeArgs } from './wsl.js';

// How a session of each kind is started. An adapter turns what the user asked for (the
// launcher's arguments, a model, a conversation to continue) into the command line and the
// environment the program needs to report to ShellYard, reads what the program reports, and
// cleans up after it. A kind with no adapter is started exactly as its launcher says.
//
// Supporting another AI tool takes traits for its kind (shared/agents.ts) and an adapter here.
// A tool that can run a command at the end of a turn points it at the report script
// (hook/report.js), which posts what the tool hands it to /api/report/<session>; the adapter's
// parseReport says what that means.

export interface LaunchContext {
  sessionId: string;
  /** Where the hosted program reports to, and the token it must show. */
  port: number;
  hookToken: string;
  hookScriptPath: string;
  statusScriptPath: string;
  /** The generic report script: posts the JSON it is given (last argument, or stdin) to /api/report. */
  reportScriptPath: string;
  /** The command the launcher runs (wsl.exe when the program runs inside WSL). */
  command: string;
  /** The launcher's own arguments, passed on after the adapter's. */
  args: string[];
  /** Arguments of ShellYard's own for the program (a schedule's permission mode), never the launcher's. */
  ownArgs: string[];
  /** The environment the session would get without the adapter (WSLENV is merged, not replaced). */
  env: Record<string, string | undefined>;
  /**
   * The conversation is continued if its transcript is found where the program keeps it, else
   * started: a session brought back after a restart, in a place only the program itself can look.
   */
  resumeIfPresent: boolean;
  model: string | null;
  /** A saved conversation to continue; null starts the new conversation `conversationId`. */
  resumeId: string | null;
  conversationId: string | null;
}

export interface AgentLaunch {
  args: string[];
  env: Record<string, string>;
}

/** What a report of the program says, as far as ShellYard follows it. */
export interface AgentReport {
  /** The program's turn is over: the user has an answer to read. */
  turnEnd: boolean;
  /** The conversation the program is holding, if it names one. */
  conversationId: string | null;
  /** The folder it is working in, if it says. */
  cwd: string | null;
}

/** Thrown by an adapter's launch when the command line cannot be prepared; the message says why. */
export class AgentLaunchError extends Error {}

export interface AgentAdapter {
  /**
   * Whether a new conversation can be started under an id ShellYard chooses (then the session's
   * own id). Otherwise the conversation is known only once the program reports it.
   */
  namesConversation: boolean;
  /** The command line and environment of a start; called again on every restart. */
  launch(c: LaunchContext): AgentLaunch;
  /** Reads a report the program sent through the report script; null when it is not one. */
  parseReport?(raw: unknown): AgentReport | null;
  /** Removes what launch left on disk for the session, once its process has ended. Never throws. */
  cleanup(sessionId: string): void;
  /** Whether a session of this program run by this command is its conversations' kind in WSL. */
  inWsl(command: string): boolean;
  /** The arguments of wsl.exe that continue a conversation held in a WSL distribution. */
  wslResumeArgs(distro: string, cwd: string, configDir?: string): string[];
}

const claude: AgentAdapter = {
  namesConversation: true,
  launch(c) {
    try {
      const { args, env } = prepareClaudeLaunch({
        sessionId: c.sessionId,
        port: c.port,
        hookToken: c.hookToken,
        model: c.model,
        hookScriptPath: c.hookScriptPath,
        statusScriptPath: c.statusScriptPath,
        extraArgs: c.args,
        claudeArgs: c.ownArgs,
        resumeId: c.resumeId,
        conversationId: c.conversationId ?? undefined,
        // Claude Code inside WSL: ShellYard's arguments go in through the shell in Linux.
        wsl: isWslCommand(c.command) ? { wslenv: c.env.WSLENV, resumeIfPresent: c.resumeIfPresent } : undefined,
      });
      return { args, env };
    } catch (e) {
      if (e instanceof ClaudeLaunchError) throw new AgentLaunchError(e.message);
      throw e;
    }
  },
  cleanup: cleanupClaudeLaunch,
  inWsl: isWslCommand,
  wslResumeArgs,
};

/** The variables a report script needs to find ShellYard and to be let in. */
function reportEnv(c: LaunchContext): Record<string, string> {
  return { SHELLYARD_SESSION_ID: c.sessionId, SHELLYARD_PORT: String(c.port), SHELLYARD_HOOK_TOKEN: c.hookToken };
}

/**
 * A TOML string. A literal string ('...') when it can be one: it needs no escaping, so a Windows
 * path keeps its backslashes and the argument carries no double quote through cmd.exe.
 */
export function tomlString(s: string): string {
  return /^[^'\x00-\x08\x0a-\x1f\x7f]*$/.test(s) ? `'${s}'` : JSON.stringify(s);
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/**
 * The Codex CLI. It is followed from its output; the program it runs at the end of every turn
 * (notify) is the report script, given as a config override so the user's files are not
 * touched. It names its conversations itself: the id is known from the first turn's report,
 * and `codex resume <id>` continues it.
 */
const codex: AgentAdapter = {
  namesConversation: false,
  launch(c) {
    const notify = `notify=[${tomlString(process.execPath)}, ${tomlString(c.reportScriptPath)}]`;
    const args = [...(c.resumeId ? ['resume', c.resumeId] : []), '-c', notify, ...(c.model ? ['-m', c.model] : []), ...c.args];
    return { args, env: reportEnv(c) };
  },
  parseReport(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.type !== 'string') return null;
    return { turnEnd: o.type === 'agent-turn-complete', conversationId: str(o['thread-id']), cwd: str(o.cwd) };
  },
  cleanup() {
    // Nothing is written to disk for a Codex session.
  },
  // Codex runs where ShellYard runs: no WSL variant of it is handled.
  inWsl: () => false,
  wslResumeArgs: () => [],
};

const ADAPTERS: Partial<Record<SessionKind, AgentAdapter>> = { claude, codex };

export function adapterOf(kind: SessionKind): AgentAdapter | null {
  return ADAPTERS[kind] ?? null;
}

/** Runs the cleanup of every adapter for a session, whatever its kind is now. */
export function cleanupLaunch(sessionId: string): void {
  for (const a of Object.values(ADAPTERS)) a?.cleanup(sessionId);
}

/**
 * The kind whose saved conversations are listed in the Conversations view, and the built-in
 * launcher that continues them. Only Claude Code's are read for now; a session of another kind
 * that keeps conversations continues its own when it is reopened or restored.
 */
export const CONVERSATION_KIND: SessionKind = 'claude';
export const CONVERSATION_LAUNCHER = 'builtin-claude';
