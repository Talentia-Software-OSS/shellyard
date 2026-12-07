import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LanAccess } from './lan.js';
import { isLanHost } from './lan-net.js';

// The pairing listener (phone access): open for a few minutes after "Add device" on the
// computer, on a port of its own, without a device certificate (the device has none yet). It
// serves the page the device opens first, the root of the network, and the device's own
// certificate file, once. Everything needs the code of the pairing, which only the QR code
// shown on the computer carries.

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function page(res: ServerResponse, status: number, title: string, body: string, method: string): void {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<body style="font:16px/1.5 system-ui,sans-serif;margin:1.25rem;max-width:40rem;color:#1b1f27;background:#fff">${body}</body>`;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    ...HEADERS,
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(method === 'HEAD' ? undefined : html);
}

const BUTTON = 'display:inline-block;padding:.7rem 1.1rem;border-radius:8px;background:#1f4f9e;color:#fff;text-decoration:none;font-weight:600';
const NOTE = 'background:#fff4d6;border:1px solid #e0c36a;border-radius:8px;padding:.6rem .8rem';

function pairingPage(o: { name: string; rootName: string; code: string; appUrl: string; minutes: number; downloaded: boolean }): string {
  const name = escapeHtml(o.name);
  const root = escapeHtml(o.rootName);
  const q = `?c=${o.code}`;
  return `<h1 style="font-size:1.4rem">Pair “${name}” with ShellYard</h1>
<p style="${NOTE}"><b>Only on a network you trust</b> (your home Wi-Fi, say; not a public, hotel or guest one). This page closes in ${o.minutes} minutes.</p>
<h2 style="font-size:1.15rem">1 · Trust this network's ShellYard root</h2>
<p>Once per phone and network; skip it if this phone was paired on this network before.</p>
<p><a href="/root.crt${q}" style="${BUTTON}">Download the root</a></p>
<p><b>Before you trust it, compare its fingerprint</b>: open the certificate's details on the phone. Its SHA-256 fingerprint must <b>start with the code the computer shows</b>, not with anything on this page. If it does not, stop and remove it: something else answered in ShellYard's place.</p>
<details><summary><b>iPhone or iPad</b></summary><ol>
<li>Tap <b>Download the root</b>, then <b>Allow</b>.</li>
<li>Settings › General › <b>VPN &amp; Device Management</b> › <b>${root}</b> › <b>More Details</b>: compare the SHA-256 fingerprint, then <b>Install</b>.</li>
<li>Settings › General › About › <b>Certificate Trust Settings</b>: switch on <b>${root}</b>.</li></ol></details>
<details><summary><b>Android</b></summary><ol>
<li>Tap <b>Download the root</b>.</li>
<li>Settings: search for <b>CA certificate</b> (Security › Encryption &amp; credentials › Install a certificate › <b>CA certificate</b>) and pick the file.</li>
<li>Settings › … › <b>Trusted credentials</b> › User › <b>${root}</b>: compare the SHA-256 fingerprint.</li></ol></details>
<h2 style="font-size:1.15rem">2 · Install this phone's own certificate</h2>
<p>${o.downloaded ? '<b>Already downloaded.</b> It is handed out once: if it did not reach this phone, add the device again on the computer.' : `<a href="/device.p12${q}" style="${BUTTON}">Download this phone's certificate</a>`}</p>
<p>It is handed out once. Its password is shown on the computer, never here.</p>
<details><summary><b>iPhone or iPad</b></summary><ol><li>Settings › <b>Profile Downloaded</b> › <b>Install</b>, and type the password shown on the computer.</li></ol></details>
<details><summary><b>Android</b></summary><ol><li>Settings: search for <b>user certificate</b> (Install a certificate › <b>VPN &amp; app user certificate</b>), pick the file, and type the password shown on the computer.</li></ol></details>
<h2 style="font-size:1.15rem">3 · Open ShellYard</h2>
<p><a href="${escapeHtml(o.appUrl)}" style="${BUTTON}">Open ShellYard</a></p>
<p>If the browser asks for a certificate, choose <b>${name}</b>. ShellYard then asks the computer to let this phone in: check that both show the same six-digit code.</p>`;
}

/** The request handler of the pairing listener. */
export function createPairingHandler(lan: Pick<LanAccess, 'pairingFor' | 'takeDeviceFile' | 'rootDer'>, now: () => number = Date.now): (req: IncomingMessage, res: ServerResponse) => void {
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const method = req.method ?? 'GET';
    const port = req.socket.localPort ?? 0;
    // An IPv4 address with this port only: a name pointing here (DNS rebinding) gets nothing.
    if (!isLanHost(req.headers.host, port)) {
      res.writeHead(403, HEADERS).end();
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, HEADERS).end();
      return;
    }
    const url = new URL(req.url ?? '/', 'https://pairing.invalid');
    const code = url.searchParams.get('c');
    const pairing = lan.pairingFor(code, port);
    if (!pairing) {
      page(res, 404, 'ShellYard', '<h1 style="font-size:1.3rem">This pairing link has expired</h1><p>On the computer, open Phone access and add the device again.</p>', method);
      return;
    }
    if (url.pathname === '/pair') {
      const minutes = Math.max(1, Math.ceil((pairing.expiresAt - now()) / 60_000));
      page(res, 200, 'Pair with ShellYard', pairingPage({ name: pairing.name, rootName: pairing.root.name, code: code!, appUrl: pairing.appUrl, minutes, downloaded: pairing.downloaded }), method);
      return;
    }
    if (url.pathname === '/root.crt') {
      const der = lan.rootDer();
      if (!der) return void res.writeHead(404, HEADERS).end();
      res.writeHead(200, { ...HEADERS, 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="ShellYard-root.crt"', 'content-length': String(der.length) });
      res.end(method === 'HEAD' ? undefined : der);
      return;
    }
    if (url.pathname === '/device.p12') {
      // A HEAD would use up the one download without delivering it.
      if (method === 'HEAD') return void res.writeHead(200, { ...HEADERS, 'content-type': 'application/x-pkcs12' }).end();
      const taken = lan.takeDeviceFile(code, port);
      if (!taken) {
        page(res, 410, 'ShellYard', '<h1 style="font-size:1.3rem">Already downloaded</h1><p>This phone\'s certificate is handed out once. If it did not arrive, add the device again on the computer.</p>', method);
        return;
      }
      res.writeHead(200, { ...HEADERS, 'content-type': 'application/x-pkcs12', 'content-disposition': 'attachment; filename="ShellYard-device.p12"', 'content-length': String(taken.file.length) });
      res.end(taken.file);
      return;
    }
    res.writeHead(404, HEADERS).end();
  };
  // Whatever a request holds (an address that is not a URL), it gets an answer and the
  // connection is closed: nothing a device sends before it is known may throw or hang.
  return (req, res) => {
    try {
      handle(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(400, { ...HEADERS, connection: 'close' }).end();
      else res.destroy();
    }
  };
}
