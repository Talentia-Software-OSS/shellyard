import { followsStatus, traitsOf } from '../shared/agents.js';
import type { HookName, Reason, SessionKind, Status } from '../shared/types.js';

export interface StatusState {
  status: Status;
  reason: Reason;
}

export type StatusEvent =
  | { type: 'hook'; name: HookName; idleReminder?: boolean }
  | { type: 'input' }
  /** recentInput: the user typed lately, so what the program writes is likely its answer. */
  | { type: 'output'; recentInput?: boolean }
  | { type: 'silence' }
  /** The program said that its turn is over (an adapter read it from a report). */
  | { type: 'turn-end' }
  | { type: 'ack' }
  | { type: 'exit' };

const WORKING: StatusState = { status: 'working', reason: null };
const EXITED: StatusState = { status: 'exited', reason: null };
const IDLE: StatusState = { status: 'idle', reason: null };
const FINISHED: StatusState = { status: 'attention', reason: 'finished' };

/**
 * A tool followed from its output: it is working while it writes, possibly waiting for the
 * user once it has gone quiet, and idle once the user has seen that (the button, or typing a
 * reply). From idle it only starts working after the user typed: a banner at launch, a redraw or
 * a late echo is output too, and must not call for the user five seconds later. A tool that
 * reports the end of its turns is finished then, and stays so while it redraws its screen, until
 * the user types or marks it as seen.
 */
function fromOutput(s: StatusState, e: StatusEvent): StatusState {
  const finished = s.status === 'attention' && s.reason === 'finished';
  switch (e.type) {
    case 'output':
      if (finished) return s;
      if (s.status === 'idle') return e.recentInput ? WORKING : s;
      return s.status === 'working' ? s : WORKING;
    case 'turn-end':
      return FINISHED;
    case 'silence':
      return s.status === 'working' ? { status: 'attention', reason: 'maybe-waiting' } : s;
    case 'input':
    case 'ack':
      return s.status === 'attention' ? IDLE : s;
    default:
      return s;
  }
}

export function initialState(kind: SessionKind): StatusState {
  return followsStatus(kind) ? { status: 'idle', reason: null } : { status: 'running', reason: null };
}

/**
 * Pure status transition. Anything not handled returns the state unchanged, so an
 * unexpected event can never move a session out of "attention" by accident.
 */
export function reduce(kind: SessionKind, s: StatusState, e: StatusEvent): StatusState {
  if (s.status === 'exited') return s;
  if (e.type === 'exit') return EXITED;
  const source = traitsOf(kind).status;
  if (source === 'none') return s;
  if (source === 'output') return fromOutput(s, e);

  switch (e.type) {
    case 'hook':
      switch (e.name) {
        case 'UserPromptSubmit':
          return WORKING;
        case 'PreToolUse':
        case 'PostToolUse':
          // Subagents and parallel tool calls keep reporting while the main prompt waits for
          // a permission. Only the user's answer (input), a new prompt or the end of the turn
          // may clear "blocked"; approval always arrives as input first.
          if (s.status === 'attention' && s.reason === 'blocked') return s;
          return WORKING;
        case 'Stop':
          return { status: 'attention', reason: 'finished' };
        case 'PermissionRequest':
          // Asked before the menu shows, and before other hooks or the permission mode have had
          // their say: it may never reach the user. The notification that the menu is open
          // (Notification, permission_prompt) is what blocks the session.
          return s;
        case 'SessionStart':
          // A Claude Code started in the shell where one ended: Claude again, waiting for a prompt.
          // Anywhere else (a /clear, a compaction) nothing changes.
          return s.status === 'running' ? { status: 'idle', reason: null } : s;
        case 'SessionEnd':
          // Claude Code exited and what remains (a shell after `claude; bash`) is no longer
          // Claude: no prompt is typed into it, and it waits for nobody.
          return { status: 'running', reason: null };
        case 'Notification':
          // An idle reminder only matters if we still believed Claude was working.
          if (e.idleReminder && s.status !== 'working') return s;
          return { status: 'attention', reason: 'blocked' };
      }
      return s;
    case 'input':
      return s.status === 'attention' && s.reason === 'blocked' ? WORKING : s;
    case 'output':
      return s.status === 'attention' && s.reason === 'maybe-waiting' ? WORKING : s;
    case 'silence':
      return s.status === 'working' ? { status: 'attention', reason: 'maybe-waiting' } : s;
    case 'ack':
      return s.status === 'attention' && s.reason === 'finished' ? { status: 'idle', reason: null } : s;
    case 'turn-end':
      return FINISHED;
  }
}
