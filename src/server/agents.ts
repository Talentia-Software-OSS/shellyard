import type { SessionKind } from '../shared/agents.js';
import { ClaudeLaunchError, cleanupClaudeLaunch, prepareClaudeLaunch } from './claude-launch.js';
import { isWslCommand, wslResumeArgs } from './wsl.js';

// How a session of each kind is started. An adapter turns what the user asked for (the
// launcher's arguments, a model, a conversation to continue) into the command line and the
// environment the program needs to report to ShellYard, and cleans up after it. A kind with no
// adapter is started exactly as its launcher says.

export interface LaunchContext {
  sessionId: string;
  /** Where the hosted program reports to, and the token it must show. */
  port: number;
  hookToken: string;
  hookScriptPath: string;
  statusScriptPath: string;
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

/** Thrown by an adapter's launch when the command line cannot be prepared; the message says why. */
export class AgentLaunchError extends Error {}

export interface AgentAdapter {
  /** The command line and environment of a start; called again on every restart. */
  launch(c: LaunchContext): AgentLaunch;
  /** Removes what launch left on disk for the session, once its process has ended. Never throws. */
  cleanup(sessionId: string): void;
  /** Whether a session of this program run by this command is its conversations' kind in WSL. */
  inWsl(command: string): boolean;
  /** The arguments of wsl.exe that continue a conversation held in a WSL distribution. */
  wslResumeArgs(distro: string, cwd: string, configDir?: string): string[];
}

const claude: AgentAdapter = {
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

const ADAPTERS: Partial<Record<SessionKind, AgentAdapter>> = { claude };

export function adapterOf(kind: SessionKind): AgentAdapter | null {
  return ADAPTERS[kind] ?? null;
}

/** Runs the cleanup of every adapter for a session, whatever its kind is now. */
export function cleanupLaunch(sessionId: string): void {
  for (const a of Object.values(ADAPTERS)) a?.cleanup(sessionId);
}

/**
 * The kind whose saved conversations are listed and continued, and the built-in launcher that
 * continues them. Only Claude Code's conversations are read for now.
 */
export const CONVERSATION_KIND: SessionKind = 'claude';
export const CONVERSATION_LAUNCHER = 'builtin-claude';
