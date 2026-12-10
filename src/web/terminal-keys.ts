import { traitsOf } from '../shared/agents.js';
import type { SessionKind } from '../shared/types.js';

/**
 * Shift+Enter starts a new line in Claude Code's prompt, as it does in Windows Terminal.
 *
 * xterm.js sends Enter as a plain CR whatever Shift says, so Claude Code would take it as
 * Enter and submit. It is sent as ESC CR instead: what Alt+Enter already sends, and what Claude
 * Code's own terminal setup binds Shift+Enter to. Only in a Claude Code session: a shell, and the
 * programs run in it, would take ESC CR as Alt+Enter (cmd may even take the ESC as clearing the
 * line), so there Shift+Enter is left to xterm. Ctrl+Enter stays Enter, as in Windows Terminal.
 * While an IME composition is open, Enter belongs to the composition.
 */
export const NEWLINE_SEQUENCE = '\x1b\r';

export function isNewlineKey(
  e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean },
  kind: SessionKind,
): boolean {
  return traitsOf(kind).richInput && e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing;
}
