import type { SessionKind } from '../shared/agents.js';
import { cleanupClaudeLaunch, prepareClaudeLaunch } from './claude-launch.js';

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
  /** The launcher's own arguments, passed on after the adapter's. */
  args: string[];
  model: string | null;
  /** A saved conversation to continue; null starts the new conversation `conversationId`. */
  resumeId: string | null;
  conversationId: string | null;
}

export interface AgentLaunch {
  args: string[];
  env: Record<string, string>;
}

export interface AgentAdapter {
  /** The command line and environment of a start; called again on every restart. */
  launch(c: LaunchContext): AgentLaunch;
  /** Removes what launch left on disk for the session, once its process has ended. Never throws. */
  cleanup(sessionId: string): void;
}

const claude: AgentAdapter = {
  launch(c) {
    const { args, env } = prepareClaudeLaunch({
      sessionId: c.sessionId,
      port: c.port,
      hookToken: c.hookToken,
      model: c.model,
      hookScriptPath: c.hookScriptPath,
      statusScriptPath: c.statusScriptPath,
      extraArgs: c.args,
      resumeId: c.resumeId,
      conversationId: c.conversationId ?? undefined,
    });
    return { args, env };
  },
  cleanup: cleanupClaudeLaunch,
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
