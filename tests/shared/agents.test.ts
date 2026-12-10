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
  it('reads an unknown kind as an AI tool, not a shell', () => expect(kindFromSaved('gemini')).toBe('agent'));
  it('reads a missing or empty kind as a shell', () => {
    for (const v of [undefined, null, '', '  ', 3]) expect(kindFromSaved(v)).toBe('shell');
  });
});

describe('parseKind', () => {
  it('names a known kind whatever its case', () => expect(parseKind('Agent')).toBe('agent'));
  it('names nothing for an unknown or missing kind', () => {
    for (const v of ['gemini', '', undefined, 3]) expect(parseKind(v)).toBeUndefined();
  });
});

describe('traits', () => {
  it('knows only its kinds', () => {
    expect(isSessionKind('claude')).toBe(true);
    expect(isSessionKind('codex')).toBe(true);
    expect(isSessionKind('gemini')).toBe(false);
    expect(isSessionKind(undefined)).toBe(false);
  });
  it('follows the status of AI tools only', () => {
    expect(followsStatus('claude')).toBe(true);
    expect(followsStatus('codex')).toBe(true);
    expect(followsStatus('agent')).toBe(true);
    expect(followsStatus('shell')).toBe(false);
  });
  it('gives each kind what its program can do', () => {
    const of = (k: (typeof SESSION_KINDS)[number]): boolean[] => {
      const t = AGENT_TRAITS[k];
      return [t.prompts, t.conversations, t.models, t.listedModels];
    };
    expect(of('claude')).toEqual([true, true, true, true]);
    // Codex keeps conversations and takes a model, typed in; nothing says when it is ready for a prompt.
    expect(of('codex')).toEqual([false, true, true, false]);
    expect(of('agent')).toEqual([false, false, false, false]);
    expect(of('shell')).toEqual([false, false, false, false]);
  });
  it('offers every kind', () => expect([...KIND_ORDER].sort()).toEqual([...SESSION_KINDS].sort()));
});

describe('canMarkSeen', () => {
  const s = (kind: 'claude' | 'codex' | 'agent' | 'shell', status: string, reason: string | null) => ({ kind, status, reason });
  it('offers it for a finished turn of any kind', () => {
    for (const k of ['claude', 'codex', 'agent'] as const) expect(canMarkSeen(s(k, 'attention', 'finished'))).toBe(true);
  });
  it('offers it for possibly waiting only when the status comes from the output', () => {
    expect(canMarkSeen(s('agent', 'attention', 'maybe-waiting'))).toBe(true);
    expect(canMarkSeen(s('codex', 'attention', 'maybe-waiting'))).toBe(true);
    expect(canMarkSeen(s('claude', 'attention', 'maybe-waiting'))).toBe(false);
  });
  it('never for blocked or a session that is not waiting', () => {
    expect(canMarkSeen(s('agent', 'attention', 'blocked'))).toBe(false);
    expect(canMarkSeen(s('agent', 'working', null))).toBe(false);
  });
});
