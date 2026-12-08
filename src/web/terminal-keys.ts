/**
 * Shift+Enter starts a new line in Claude Code's prompt, as it does in Windows Terminal.
 *
 * xterm.js sends Enter as a plain CR whatever Shift says, so Claude Code would take it as
 * Enter and submit. It is sent as ESC CR instead: what Alt+Enter already sends, and what Claude
 * Code's own terminal setup binds Shift+Enter to. A shell takes ESC CR as Alt+Enter, which most
 * of them treat like Enter. Ctrl+Enter stays Enter, as in Windows Terminal.
 */
export const NEWLINE_SEQUENCE = '\x1b\r';

export function isNewlineKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
}
