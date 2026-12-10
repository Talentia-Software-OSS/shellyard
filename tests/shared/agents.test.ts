import { describe, expect, it } from 'vitest';
import { AGENT_TRAITS, canMarkSeen, followsStatus, isSessionKind, KIND_ORDER, kindFromSaved, parseKind, SESSION_KINDS } from '../../src/shared/agents.js';

describe('kindFromSaved', () => {
  it('keeps a known kind', () => {
    for (const k of SESSION_KINDS) expect(kindFromSaved(k)).toBe(k);
  });
  it('ignores case and spaces of a known kind', () => {
    expect(kindFromSaved('Shell')).toBe('shell');
    expect(kindFromSaved(' CLAUDE ')).toBe('claude');
  });
  it('reads an unknown kind as an AI tool, not a shell', () => expect(kindFromSaved('codex')).toBe('agent'));
  it('reads a missing or empty kind as a shell', () => {
    for (const v of [undefined, null, '', '  ', 3]) expect(kindFromSaved(v)).toBe('shell');
  });
});

describe('parseKind', () => {
  it('names a known kind whatever its case', () => expect(parseKind('Agent')).toBe('agent'));
  it('names nothing for an unknown or missing kind', () => {
    for (const v of ['codex', '', undefined, 3]) expect(parseKind(v)).toBeUndefined();
  });
});

describe('traits', () => {
  it('knows only its kinds', () => {
    expect(isSessionKind('claude')).toBe(true);
    expect(isSessionKind('codex')).toBe(false);
    expect(isSessionKind(undefined)).toBe(false);
  });
  it('follows the status of AI tools only', () => {
    expect(followsStatus('claude')).toBe(true);
    expect(followsStatus('agent')).toBe(true);
    expect(followsStatus('shell')).toBe(false);
  });
  it('gives prompts, conversations and models to Claude Code only for now', () => {
    for (const k of SESSION_KINDS) {
      const t = AGENT_TRAITS[k];
      expect([t.prompts, t.conversations, t.models]).toEqual(k === 'claude' ? [true, true, true] : [false, false, false]);
    }
  });
  it('offers every kind', () => expect([...KIND_ORDER].sort()).toEqual([...SESSION_KINDS].sort()));
});

describe('canMarkSeen', () => {
  const s = (kind: 'claude' | 'agent' | 'shell', status: string, reason: string | null) => ({ kind, status, reason });
  it('offers it for a finished turn of any kind', () => {
    expect(canMarkSeen(s('claude', 'attention', 'finished'))).toBe(true);
  });
  it('offers it for possibly waiting only when the status comes from the output', () => {
    expect(canMarkSeen(s('agent', 'attention', 'maybe-waiting'))).toBe(true);
    expect(canMarkSeen(s('claude', 'attention', 'maybe-waiting'))).toBe(false);
  });
  it('never for blocked or a session that is not waiting', () => {
    expect(canMarkSeen(s('agent', 'attention', 'blocked'))).toBe(false);
    expect(canMarkSeen(s('agent', 'working', null))).toBe(false);
  });
});
