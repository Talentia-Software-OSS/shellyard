import { describe, expect, it } from 'vitest';
import { AGENT_TRAITS, followsStatus, isSessionKind, KIND_ORDER, kindFromSaved, SESSION_KINDS } from '../../src/shared/agents.js';

describe('kindFromSaved', () => {
  it('keeps a known kind', () => {
    for (const k of SESSION_KINDS) expect(kindFromSaved(k)).toBe(k);
  });
  it('reads an unknown kind as an AI tool, not a shell', () => expect(kindFromSaved('gemini')).toBe('agent'));
  it('reads a missing or empty kind as a shell', () => {
    for (const v of [undefined, null, '', '  ', 3]) expect(kindFromSaved(v)).toBe('shell');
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
