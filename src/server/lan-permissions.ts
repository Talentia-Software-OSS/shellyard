import type { LanLevel } from '../shared/types.js';
import { promptText } from './prompt-delivery.js';

// What a paired device may ask of the API, by method and path. An allow-list: whatever is not
// here is refused on the phone listener, so an endpoint added later is never reachable from a
// phone by accident (tests/server/lan-permissions.test.ts lists every endpoint of http.ts).
//
// - "answer" (every approved device): watch the sessions and terminals, answer permission
//   requests (once or deny, never a rule), send prompts to Claude sessions waiting for one;
// - "full" (only when switched on for that device, on the computer): what the page on this
//   computer may do, except managing phone access itself and opening things on the computer's
//   screen (an editor, a file manager), which a phone user cannot see.
// The hooks, status reports, shutdown and health check are never served on the phone listener.

interface Route {
  method: string;
  path: RegExp;
  level: LanLevel;
}

const ID = '[^/]+';
const r = (method: string, path: string, level: LanLevel): Route => ({ method, path: new RegExp(`^${path}$`), level });

export const LAN_ROUTES: readonly Route[] = [
  // Watching: the same data the WebSocket sends every page.
  r('GET', '/api/sessions', 'answer'),
  r('GET', '/api/stories', 'answer'),
  r('GET', '/api/meta', 'answer'),
  r('GET', '/api/usage', 'answer'),
  r('GET', '/api/flow', 'answer'),
  r('GET', '/api/schedules', 'answer'),
  r('GET', '/api/closed', 'answer'),
  r('GET', '/api/errors', 'answer'),
  r('GET', '/api/sounds', 'answer'),
  r('GET', `/api/sounds/${ID}`, 'answer'),
  r('GET', `/api/backgrounds/${ID}`, 'answer'),
  // Answering, prompting, acknowledging; and the page's own error reports.
  r('POST', `/api/sessions/${ID}/answer`, 'answer'),
  r('POST', `/api/sessions/${ID}/ack`, 'answer'),
  r('POST', '/api/sessions/prompt', 'answer'),
  r('POST', '/api/errors', 'answer'),
  r('POST', '/api/errors/seen', 'answer'),
  r('POST', `/api/errors/${ID}/seen`, 'answer'),

  // Full control.
  r('POST', '/api/sessions', 'full'),
  r('PUT', '/api/sessions/order', 'full'),
  r('PATCH', `/api/sessions/${ID}`, 'full'),
  r('DELETE', `/api/sessions/${ID}`, 'full'),
  r('POST', `/api/sessions/${ID}/worktree`, 'full'),
  r('PUT', '/api/stories/order', 'full'),
  r('POST', '/api/stories', 'full'),
  r('PATCH', `/api/stories/${ID}`, 'full'),
  r('DELETE', `/api/stories/${ID}`, 'full'),
  r('POST', `/api/stories/${ID}/rules`, 'full'),
  r('PATCH', `/api/rules/${ID}`, 'full'),
  r('DELETE', `/api/rules/${ID}`, 'full'),
  r('PUT', '/api/profiles', 'full'),
  r('PUT', '/api/profiles/order', 'full'),
  r('POST', '/api/backgrounds', 'full'),
  r('POST', '/api/sounds', 'full'),
  r('PUT', '/api/sounds/settings', 'full'),
  r('PATCH', `/api/sounds/${ID}`, 'full'),
  r('DELETE', `/api/sounds/${ID}`, 'full'),
  r('POST', '/api/schedules', 'full'),
  r('PATCH', `/api/schedules/${ID}`, 'full'),
  r('DELETE', `/api/schedules/${ID}`, 'full'),
  r('POST', `/api/schedules/${ID}/run`, 'full'),
  r('POST', `/api/closed/${ID}/reopen`, 'full'),
  r('DELETE', `/api/closed/${ID}`, 'full'),
  r('GET', '/api/conversations', 'full'),
  r('GET', '/api/folders', 'full'),
  r('GET', '/api/recipes', 'full'),
  r('POST', '/api/recipes', 'full'),
  r('PUT', `/api/recipes/${ID}`, 'full'),
  r('DELETE', `/api/recipes/${ID}`, 'full'),
  r('POST', '/api/tickets', 'full'),
  r('GET', '/api/git/worktrees', 'full'),
  r('POST', '/api/git/worktrees', 'full'),
  r('DELETE', '/api/git/worktrees', 'full'),
  r('GET', '/api/git/branches', 'full'),
  r('GET', '/api/git/status', 'full'),
  r('GET', '/api/git/changes', 'full'),
  r('GET', '/api/git/diff', 'full'),
  r('POST', '/api/git/switch', 'full'),
];

/** The level a request needs on the phone listener; null when it is not served there at all. */
export function lanLevelFor(method: string, path: string): LanLevel | null {
  const m = method === 'HEAD' ? 'GET' : method;
  return LAN_ROUTES.find((x) => x.method === m && x.path.test(path))?.level ?? null;
}

export function levelAllows(granted: LanLevel, needed: LanLevel): boolean {
  return granted === 'full' || needed === 'answer';
}

/**
 * Why a prompt may not be sent by a device that only answers: Claude Code reads a few leading
 * characters as something other than a prompt. "!" runs a shell command, "/" a command of Claude
 * Code (such as /permissions), "#" writes to memory, "&" hands the task to the cloud.
 */
export function promptRefusedForAnswerLevel(prompt: string): string | null {
  // Checked on what is typed (control characters are taken out then), past spaces and
  // invisible characters, which a terminal may drop as well.
  const first = promptText(prompt).replace(/^[\s\p{Cf}]+/u, '')[0];
  if (first === '!' || first === '/' || first === '#' || first === '&') {
    return `A prompt from this device cannot start with "${first}": that is a command for Claude Code, not a prompt. Allow full control for this device on the computer to send it.`;
  }
  return null;
}
