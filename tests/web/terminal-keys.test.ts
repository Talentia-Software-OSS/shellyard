import { describe, expect, it } from 'vitest';
import { NEWLINE_SEQUENCE, isNewlineKey } from '../../src/web/terminal-keys.js';

type Mods = Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean }>;
const key = (k: string, mods: Mods = {}) => ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, isComposing: false, ...mods });

describe('isNewlineKey', () => {
  it('takes Shift+Enter as a new line in a Claude Code session', () => {
    expect(isNewlineKey(key('Enter', { shiftKey: true }), 'claude')).toBe(true);
  });

  it('leaves Shift+Enter to xterm in a shell, where ESC CR would be Alt+Enter', () => {
    expect(isNewlineKey(key('Enter', { shiftKey: true }), 'shell')).toBe(false);
  });

  it('leaves Shift+Enter to an open IME composition', () => {
    expect(isNewlineKey(key('Enter', { shiftKey: true, isComposing: true }), 'claude')).toBe(false);
  });

  it('leaves plain Enter, Ctrl+Enter, Alt+Enter, Cmd+Enter and other keys to the terminal', () => {
    expect(isNewlineKey(key('Enter'), 'claude')).toBe(false);
    expect(isNewlineKey(key('Enter', { ctrlKey: true }), 'claude')).toBe(false);
    expect(isNewlineKey(key('Enter', { ctrlKey: true, shiftKey: true }), 'claude')).toBe(false);
    expect(isNewlineKey(key('Enter', { altKey: true }), 'claude')).toBe(false);
    expect(isNewlineKey(key('Enter', { shiftKey: true, altKey: true }), 'claude')).toBe(false);
    expect(isNewlineKey(key('Enter', { metaKey: true }), 'claude')).toBe(false);
    expect(isNewlineKey(key('a', { shiftKey: true }), 'claude')).toBe(false);
  });
});

describe('NEWLINE_SEQUENCE', () => {
  it('is ESC CR, what Claude Code reads as a new line and Alt+Enter already sends', () => {
    expect(NEWLINE_SEQUENCE).toBe('\x1b\r');
  });
});
