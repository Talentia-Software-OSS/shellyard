import type { SessionInfo } from '../shared/types.js';
import { api } from './api.js';
import { ackOnFocus } from './attention.js';
import { getState } from './store.js';

export interface AckDeps {
  ackSession: (id: string) => Promise<unknown>;
  sessions: () => SessionInfo[];
}

const live: AckDeps = { ackSession: (id) => api.ackSession(id), sessions: () => getState().sessions };

/**
 * Marks a session seen when it has finished, reading its state at the moment of the call.
 * Returns whether it asked the server to. A failure is only logged: the buttons still work.
 */
export function ackIfSeen(id: string, deps: AckDeps = live): boolean {
  const s = deps.sessions().find((x) => x.id === id);
  if (!s || !ackOnFocus(s)) return false;
  deps.ackSession(id).catch((e: unknown) => console.debug('Could not mark the session as seen', id, e));
  return true;
}
