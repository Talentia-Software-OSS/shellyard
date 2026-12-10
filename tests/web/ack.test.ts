import { describe, expect, it, vi } from 'vitest';
import { ackIfSeen, type AckDeps } from '../../src/web/ack.js';
import { session } from './session-fixture.js';

const deps = (sessions: ReturnType<typeof session>[], ack = vi.fn().mockResolvedValue(undefined)): AckDeps & { ack: typeof ack } => ({ ackSession: ack, sessions: () => sessions, ack });

describe('ackIfSeen', () => {
  it('acks a finished session', () => {
    const d = deps([session('a', 'attention', 'finished')]);
    expect(ackIfSeen('a', d)).toBe(true);
    expect(d.ack).toHaveBeenCalledWith('a');
  });

  it('leaves a blocked session, which needs an answer', () => {
    const d = deps([session('a', 'attention', 'blocked')]);
    expect(ackIfSeen('a', d)).toBe(false);
    expect(d.ack).not.toHaveBeenCalled();
  });

  it('leaves a possibly waiting session, which may still be working', () => {
    const d = deps([session('a', 'attention', 'maybe-waiting')]);
    expect(ackIfSeen('a', d)).toBe(false);
    expect(d.ack).not.toHaveBeenCalled();
  });

  it('leaves an unknown session and one that is not in attention', () => {
    const d = deps([session('a', 'working')]);
    expect(ackIfSeen('a', d)).toBe(false);
    expect(ackIfSeen('missing', d)).toBe(false);
    expect(d.ack).not.toHaveBeenCalled();
  });

  it('logs a failed ack instead of throwing', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const err = new Error('offline');
    const d = deps([session('a', 'attention', 'finished')], vi.fn().mockRejectedValue(err));
    expect(ackIfSeen('a', d)).toBe(true);
    await vi.waitFor(() => expect(debug).toHaveBeenCalledWith(expect.any(String), 'a', err));
    debug.mockRestore();
  });
});
