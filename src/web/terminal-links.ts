/**
 * Opening a link a program printed in a terminal (an OSC 8 hyperlink, as Claude Code prints).
 *
 * xterm's own handler opens a blank window and sets its address afterwards. The desktop app
 * refuses that blank window, since it lets only http(s) addresses leave for the browser, so the
 * link went nowhere. The window is opened on the link's address from the start instead, without
 * access back to the page. Only web links are opened; the question stays, since the text shown
 * in the terminal need not be the address it leads to.
 */
export function openTerminalLink(
  uri: string,
  deps: { confirm: (message: string) => boolean; open: (url: string, target: string, features: string) => unknown } = {
    confirm: (message) => window.confirm(message),
    open: (url, target, features) => window.open(url, target, features),
  },
): void {
  if (!isWebLink(uri)) return;
  if (!deps.confirm(`Do you want to open ${uri}?\n\nWARNING: This link could potentially be dangerous`)) return;
  deps.open(uri, '_blank', 'noopener,noreferrer');
}

function isWebLink(uri: string): boolean {
  try {
    const { protocol } = new URL(uri);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
