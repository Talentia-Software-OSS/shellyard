/**
 * Opening a link a program printed in a terminal (an OSC 8 hyperlink, as Claude Code prints).
 *
 * xterm's own handler opens a blank window and sets its address afterwards. The desktop app
 * refuses that blank window, since it lets only http(s) addresses leave for the browser, so the
 * link went nowhere. The window is opened on the link's parsed address from the start instead, without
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
  const url = webLink(uri);
  if (url === undefined) return;
  if (!deps.confirm(`Do you want to open ${url}?\n\nWARNING: This link could potentially be dangerous`)) return;
  deps.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * The address a web link leads to, as parsed, or undefined for any other kind of link. The parsed
 * form is both asked about and opened: the scheme lower-cased (the desktop app only lets out
 * addresses starting with a lower-case http(s)://), the host lower-cased and international names in
 * punycode, so the question shows exactly the address opened, look-alike domains included.
 */
function webLink(uri: string): string | undefined {
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}
