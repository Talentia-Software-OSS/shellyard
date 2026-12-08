import { describe, expect, it } from 'vitest';
import { NEWLINE_SEQUENCE, isNewlineKey } from '../../src/web/terminal-keys.js';

const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });

describe('isNewlineKey', () => {
  it('takes Shift+Enter as a new line', () => {
    expect(isNewlineKey(key('Enter', { shiftKey: true }))).toBe(true);
  });

  it('leaves plain Enter, Ctrl+Enter, Alt+Enter, Cmd+Enter and other keys to the terminal', () => {
    expect(isNewlineKey(key('Enter'))).toBe(false);
    expect(isNewlineKey(key('Enter', { ctrlKey: true }))).toBe(false);
    expect(isNewlineKey(key('Enter', { ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isNewlineKey(key('Enter', { altKey: true }))).toBe(false);
    expect(isNewlineKey(key('Enter', { shiftKey: true, altKey: true }))).toBe(false);
    expect(isNewlineKey(key('Enter', { metaKey: true }))).toBe(false);
    expect(isNewlineKey(key('a', { shiftKey: true }))).toBe(false);
  });
});

describe('NEWLINE_SEQUENCE', () => {
  it('is ESC CR, what Claude Code reads as a new line and Alt+Enter already sends', () => {
    expect(NEWLINE_SEQUENCE).toBe('\x1b\r');
  });
});
