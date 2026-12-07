// Which new windows a ShellYard page may open inside the app. A session can be shown in a window
// of its own (the page on ?detached=<session id>): that window is the app's, with the same
// isolation as the main one. Every other address leaves the app for the browser.

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for the address of a session's own window on the server of this start. */
export function isDetachedWindowUrl(url, origin) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!origin || u.origin !== origin || u.pathname !== '/') return false;
  const id = u.searchParams.get('detached');
  return id !== null && SESSION_ID.test(id) && [...u.searchParams.keys()].length === 1;
}

/** The session a window of the app shows on its own, or null for any other window. */
export function detachedSessionOf(url, origin) {
  return isDetachedWindowUrl(url, origin) ? new URL(url).searchParams.get('detached') : null;
}

/**
 * Brings a window to the front: shown if hidden, restored if minimised, then focused. The page
 * cannot do it itself, `window.focus()` on the window it opened leaves it behind or minimised.
 */
export function raise(win) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.moveTop();
  win.focus();
}

/** How much of a window must be on a screen to be found and moved: a good part of its title bar. */
const GRIP_WIDTH = 120;
const GRIP_HEIGHT = 32;

/**
 * Where a session's window goes so that it can be seen: unchanged when its title bar is on one of
 * the screens' work areas, otherwise centred on `home` (the main window's screen) and no larger
 * than it. The page asks for the place the window was last, which may be on a monitor since
 * unplugged or (from an older version) where Windows puts a minimised window, -32000; a browser
 * pulls such a window back, the app has to.
 */
export function placeOnScreen(bounds, areas, home) {
  const grip = (a) => {
    const w = Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x);
    const h = Math.min(bounds.y + GRIP_HEIGHT, a.y + a.height) - Math.max(bounds.y, a.y);
    return w >= Math.min(GRIP_WIDTH, bounds.width) && h >= Math.min(GRIP_HEIGHT, bounds.height);
  };
  if (areas.some(grip)) return bounds;
  const width = Math.min(bounds.width, home.width);
  const height = Math.min(bounds.height, home.height);
  return { x: Math.round(home.x + (home.width - width) / 2), y: Math.round(home.y + (home.height - height) / 2), width, height };
}

/** Chromium's zoom levels: 0 is 100%, each step of 0.5 about 10% more or less (25% to 500%). */
export const ZOOM_STEP = 0.5;
const ZOOM_MIN = -7.5;
const ZOOM_MAX = 8.5;

/**
 * A zoom level the app can apply: a saved or computed one kept between 25% and 500%, on a step;
 * 0 (100%) for anything else.
 */
export function zoomLevelOf(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const stepped = Math.round(raw / ZOOM_STEP) * ZOOM_STEP;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, stepped)) || 0;
}

/**
 * The items of the menu a right-click opens, from what Electron says about the place clicked
 * (`params` of webContents' context-menu event): Copy and Paste as in any Windows program, Cut
 * and Select all in a field. A terminal counts as a field: xterm puts its own text area under
 * the mouse on a right-click, so Paste reaches the session as a typed paste would. Empty where
 * nothing applies (a click on a picture, a label): no menu then.
 */
export function contextMenuItems(params) {
  const flags = params?.editFlags ?? {};
  const editable = params?.isEditable === true;
  const selected = typeof params?.selectionText === 'string' && params.selectionText.length > 0;
  if (!editable && !selected) return [];
  const items = [];
  if (editable) items.push({ role: 'cut', enabled: flags.canCut === true && selected });
  items.push({ role: 'copy', enabled: flags.canCopy === true || selected });
  // Always offered in a field: Chromium says it cannot paste when the clipboard holds only a
  // picture, which a Claude session takes (see TerminalView).
  if (editable) items.push({ role: 'paste' });
  if (editable) items.push({ type: 'separator' }, { role: 'selectAll', enabled: flags.canSelectAll !== false });
  return items;
}
