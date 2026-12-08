import { describe, expect, it, vi } from 'vitest';
import { openTerminalLink } from '../../src/web/terminal-links.js';

const deps = (answer: boolean) => ({ confirm: vi.fn(() => answer), open: vi.fn() });

describe('openTerminalLink', () => {
  it('opens a web link on its own address, once confirmed, without access back to the page', () => {
    const d = deps(true);
    openTerminalLink('https://example.com/a?b=c', d);
    expect(d.confirm).toHaveBeenCalledWith(expect.stringContaining('https://example.com/a?b=c'));
    // On its address from the start: the desktop app sends only http(s) addresses to the browser,
    // and refuses a blank window.
    expect(d.open).toHaveBeenCalledWith('https://example.com/a?b=c', '_blank', 'noopener,noreferrer');
  });

  it('opens plain http too', () => {
    const d = deps(true);
    openTerminalLink('http://localhost:3000/', d);
    expect(d.open).toHaveBeenCalledOnce();
  });

  it('opens nothing when the question is declined', () => {
    const d = deps(false);
    openTerminalLink('https://example.com/', d);
    expect(d.open).not.toHaveBeenCalled();
  });

  it('neither asks nor opens for other kinds of link', () => {
    for (const uri of ['javascript:alert(1)', 'file:///C:/Windows/System32/calc.exe', 'data:text/html,x', 'not a url']) {
      const d = deps(true);
      openTerminalLink(uri, d);
      expect(d.confirm).not.toHaveBeenCalled();
      expect(d.open).not.toHaveBeenCalled();
    }
  });
});
