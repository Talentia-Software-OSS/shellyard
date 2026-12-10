import { traitsOf } from '../shared/agents.js';
import type { SessionKind } from '../shared/types.js';

/** Claude Code's image-paste key on Windows (native and WSL alike): Alt+V. */
export const ALT_V = '\x1bv';
/** Claude Code's image-paste key on macOS and Linux: Ctrl+V. */
export const CTRL_V = '\x16';

/**
 * Whether the page runs on the machine the server runs on. Claude Code pastes an image from
 * the clipboard of its own machine, never from the browser's, so the key only helps when the
 * two are the same machine: the desktop app, or a browser on a loopback address.
 */
export function onServerMachine(hostname: string, isElectron: boolean): boolean {
  if (isElectron) return true;
  const host = hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

/**
 * What to send in place of a paste, or null to leave the paste as it is.
 *
 * With only an image on the clipboard the browser's paste carries no text, and the terminal
 * sends an empty paste that does nothing. A Claude session can paste the image itself when it
 * receives its image-paste key, which differs by platform. Text on the clipboard (even next to
 * an image, as some apps copy both) is pasted as text. A copy of files in Explorer shows as a
 * bare 'Files' type with no image type, and is left alone.
 */
export function imagePasteKeys(o: { kind: SessionKind | undefined; types: readonly string[]; hostname: string; isElectron: boolean; platform: string }): string | null {
  if (!o.kind || !traitsOf(o.kind).richInput) return null;
  if (o.types.includes('text/plain')) return null;
  if (!o.types.some((t) => t.toLowerCase().startsWith('image/'))) return null;
  if (!onServerMachine(o.hostname, o.isElectron)) return null;
  return /^Win/i.test(o.platform) ? ALT_V : CTRL_V;
}

/** The browser's platform name ("Windows", "Win32", "macOS", "MacIntel", "Linux x86_64"...). */
export function browserPlatform(nav: Navigator = navigator): string {
  const data = (nav as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  return data?.platform || nav.platform || '';
}

/** Whether the page is inside the desktop app, which exposes its bridge (see desktop/preload.cjs). */
export function inDesktopApp(w: Window & { shellyardDesktop?: unknown } = window): boolean {
  return !!w.shellyardDesktop || w.navigator.userAgent.includes('Electron');
}

/**
 * Runs `clear` once the browser's own copy has happened. Clearing the selection right away,
 * in the key handler, loses the copy: the copy event comes after the keydown, and the terminal
 * fills the clipboard from its selection then. The copy event is dispatched as part of the
 * key press, before a timer set in the key handler runs, so the timer clears after it; it also
 * clears when no copy event comes at all. The listener is only a second guarantee, in case a
 * browser dispatches the copy later.
 */
export function clearAfterCopy(target: EventTarget | undefined, clear: () => void, schedule: (fn: () => void) => void = (fn) => setTimeout(fn, 0)): void {
  let done = false;
  const once = (): void => {
    if (done) return;
    done = true;
    target?.removeEventListener('copy', onCopy);
    clear();
  };
  // Later than the terminal's own copy listener, which needs the selection still there.
  const onCopy = (): void => schedule(once);
  target?.addEventListener('copy', onCopy);
  schedule(once);
}

/**
 * Copies text without a key press to ride on (the ^C button of a touch screen). The clipboard
 * API needs a secure page (https or localhost); over plain http on a LAN address it is absent,
 * and the old copy command is used instead: with the terminal focused it fires a copy event,
 * which the terminal answers with its selection. The copy command is also tried when the
 * clipboard API refuses (the user blocked the clipboard for the page): the refusal comes at once,
 * while the click or key that asked for the copy still counts. Resolves to whether the text
 * reached the clipboard, so that what was copied is let go only then.
 */
export async function copyText(text: string, fallback: () => boolean, clipboard: Clipboard | null | undefined = navigator.clipboard): Promise<boolean> {
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Refused: the copy command below.
    }
  }
  try {
    return fallback();
  } catch {
    return false;
  }
}

/**
 * What a right-click on a terminal does, as in the terminals of each system. On Windows (cmd,
 * PowerShell, Windows Terminal, and so WSL there too) it copies the selection, or pastes when
 * nothing is selected, with no menu; Shift opens the menu anyway. On macOS and Linux a menu
 * offers Copy and Paste (Terminal, GNOME Terminal...): the browser's own, or the app's.
 * Everywhere, a click that goes to the program in the terminal (vim, tmux with the mouse on) is
 * the program's alone: no menu covers what it shows. Shift takes the click back, to the menu.
 */
export function rightClickAction(o: {
  platform: string;
  hasSelection: boolean;
  shiftKey: boolean;
  /** The program in the terminal takes mouse clicks (vim, tmux...): the click is its own. */
  programHasMouse?: boolean;
  /** Whether the page has a way to paste; without one the menu is the only way left. */
  canPaste?: boolean;
}): 'copy' | 'paste' | 'menu' | 'program' {
  if (o.shiftKey) return 'menu';
  if (o.programHasMouse) return 'program';
  if (!/^Win/i.test(o.platform)) return 'menu';
  if (o.hasSelection) return 'copy';
  return o.canPaste === false ? 'menu' : 'paste';
}

/**
 * Whether a click is a secondary click: the right button, or, on a Mac, Ctrl with the main
 * button, which opens the menu there (its contextmenu event says button 0).
 */
export function isSecondaryClick(o: { button: number; ctrlKey: boolean; platform: string }): boolean {
  return o.button === 2 || (o.button === 0 && o.ctrlKey && /^Mac/i.test(o.platform));
}

/**
 * Whether a paste from a right-click asks first. A shell without bracketed paste (cmd and
 * PowerShell never ask for it) runs each line of a paste as it comes, so a stray right-click on
 * text of several lines would run them all: as in Windows Terminal, the user is asked first. A
 * program that asked for bracketed paste (Claude Code, bash, vim) takes the paste as one block.
 */
export function pasteNeedsConfirm(o: { text: string; bracketedPaste: boolean; warn: boolean }): boolean {
  return o.warn && !o.bracketedPaste && /[\r\n]/.test(o.text);
}

/** The question asked before such a paste. */
export function multiLinePasteQuestion(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').length;
  const what = lines === 1 ? 'this line, with its line break,' : `these ${lines} lines`;
  return `Paste ${what} into the terminal? A shell may run each line as a command.\n\n(This question can be switched off in the settings menu.)`;
}

/**
 * Whether the press of a right button must be kept from the program in the terminal. Shift and a
 * right-click open the menu (see rightClickAction), so the program must not get the click too.
 * xterm already keeps a Shift press from the program on Windows and Linux, but on macOS it does
 * so only for Option: there the press would reach vim or tmux while the menu opens over them.
 */
export function rightClickKeptFromProgram(o: { button: number; shiftKey: boolean; programHasMouse: boolean; ctrlKey?: boolean; platform?: string }): boolean {
  // On a Mac, Ctrl+click is a right-click too (see isSecondaryClick).
  return o.programHasMouse && o.shiftKey && isSecondaryClick({ button: o.button, ctrlKey: !!o.ctrlKey, platform: o.platform ?? '' });
}

/**
 * Follows whether the browser refuses this page the clipboard (the user answered "Block" when a
 * right-click first pasted): reading it would then do nothing, and the menu is the way left to
 * paste. A browser that does not say (Firefox and Safari know no such permission) counts as not
 * refusing. Returns the reading, to be asked at each click.
 */
export function watchClipboardRead(permissions: Pick<Permissions, 'query'> | undefined = navigator.permissions): () => boolean {
  let refused = false;
  try {
    permissions
      ?.query({ name: 'clipboard-read' as PermissionName })
      .then((status) => {
        const read = (): void => {
          refused = status.state === 'denied';
        };
        read();
        status.addEventListener('change', read);
      })
      .catch(() => undefined);
  } catch {
    // A browser that throws on a permission it does not know: nothing is refused.
  }
  return () => refused;
}

/**
 * Whether Ctrl+C is the browser's own copy key, so that a copy event follows the key press.
 * Not on Apple systems, where the copy key is Cmd+C and Ctrl+C is only a key; and not with Shift
 * (the copy key of Linux terminals), which no browser takes for a copy.
 */
export function ctrlCCopies(platform: string, shiftKey = false): boolean {
  return !shiftKey && !/^(Mac|iP)/i.test(platform);
}
