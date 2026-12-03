import { X509Certificate } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { checkServerIdentity, connect, createServer, type Server } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuthority, DEVICE_DAYS, fingerprint, issueDeviceCertificate, issueServerCertificate, type Authority, type IssuedCertificate, type ServerCertificate } from '../../src/server/x509.js';

const PHONE_IP = '192.168.1.23';
const HOME = { ip: '192.168.1.0', prefix: 24 };
const DAY = 24 * 60 * 60 * 1000;

// OpenSSL refuses a name outside the root's constraint with "permitted subtree violation" (error
// 47), which Node reports as UNSPECIFIED. Every other reason (wrong issuer, expiry, name
// mismatch) has a name of its own, and the same certificates inside the constraint pass.
const OTHER_REASONS = /UNABLE_TO|SELF_SIGNED|EXPIRED|NOT_YET_VALID|ALTNAME|SIGNATURE/;

describe('certificates for phone access', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined)));
  });

  /** A real TLS handshake with OpenSSL's verification, the root as the only trusted one, checking `as`. */
  async function handshake(trusted: Authority, served: ServerCertificate, as: string): Promise<{ authorized: boolean; error: string | null }> {
    const server = createServer({ key: served.key, cert: served.cert }, (s) => s.end());
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve) => {
      const socket = connect({ host: '127.0.0.1', port, ca: trusted.cert, rejectUnauthorized: false, checkServerIdentity: (_h, cert) => checkServerIdentity(as, cert) });
      socket.once('secureConnect', () => {
        resolve({ authorized: socket.authorized, error: socket.authorizationError ? String(socket.authorizationError) : null });
        socket.destroy();
      });
      socket.once('error', (e) => resolve({ authorized: false, error: e.message }));
    });
  }

  /** A mutual TLS handshake: the server trusts only `root` for client certificates and asks for one. */
  async function clientHandshake(root: Authority, client: IssuedCertificate | null): Promise<{ accepted: boolean; peer: string | null }> {
    const served = issueServerCertificate(root, ['127.0.0.1']);
    let peer: string | null = null;
    const server = createServer({ key: served.key, cert: served.cert, ca: root.cert, requestCert: true, rejectUnauthorized: true }, (s) => {
      peer = s.getPeerCertificate().fingerprint256;
      s.end('ok');
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve) => {
      const socket = connect({ host: '127.0.0.1', port, ca: root.cert, ...(client ? { cert: client.cert, key: client.key } : {}), checkServerIdentity: () => undefined });
      let got = '';
      socket.on('data', (d) => (got += String(d)));
      socket.once('end', () => resolve({ accepted: got === 'ok', peer }));
      socket.once('error', () => resolve({ accepted: false, peer }));
    });
  }

  it('makes a root that is a CA, signed by itself, for ten years, without the computer name', () => {
    const now = new Date('2026-11-24T10:00:00Z');
    const root = createAuthority('ShellYard 192.168.1.0/24 ab12cd34', [HOME], now);
    const x = new X509Certificate(root.cert);
    expect(x.ca).toBe(true);
    expect(x.subject).toBe('CN=ShellYard 192.168.1.0/24 ab12cd34');
    expect(x.issuer).toBe(x.subject);
    expect(x.verify(x.publicKey)).toBe(true);
    expect(new Date(x.validTo).getUTCFullYear()).toBe(2036);
    expect(fingerprint(root.cert)).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(fingerprint(root.cert)).toBe(x.fingerprint256);
  });

  it('issues a server certificate for the address, as phones require it', () => {
    const now = new Date();
    const root = createAuthority('ShellYard test', [HOME], now);
    const served = issueServerCertificate(root, [PHONE_IP], now);
    const x = new X509Certificate(served.cert);
    const ca = new X509Certificate(root.cert);
    expect(x.ca).toBe(false);
    expect(x.checkIssued(ca)).toBe(true);
    expect(x.verify(ca.publicKey)).toBe(true);
    expect(x.checkIP(PHONE_IP)).toBe(PHONE_IP);
    expect(x.checkIP('192.168.1.24')).toBeUndefined();
    expect(x.keyUsage).toContain('1.3.6.1.5.5.7.3.1');
    expect(served.fingerprint).toBe(x.fingerprint256);
    // iOS refuses TLS server certificates valid for more than 825 days.
    expect(new Date(x.validTo).getTime() - new Date(x.validFrom).getTime()).toBeLessThan(825 * DAY);
  });

  it('passes a real TLS check for its address, trusting only the root', async () => {
    const root = createAuthority('ShellYard test', [HOME]);
    const result = await handshake(root, issueServerCertificate(root, [PHONE_IP]), PHONE_IP);
    expect(result).toEqual({ authorized: true, error: null });
  });

  it('fails the check for another root, or once expired', async () => {
    const root = createAuthority('ShellYard test', [HOME]);
    const other = createAuthority('Someone else', [HOME]);
    expect((await handshake(root, issueServerCertificate(other, [PHONE_IP]), PHONE_IP)).authorized).toBe(false);
    const expired = issueServerCertificate(root, [PHONE_IP], new Date(Date.now() - 100 * DAY), 90);
    const result = await handshake(root, expired, PHONE_IP);
    expect(result.authorized).toBe(false);
    expect(result.error).toMatch(/CERT_HAS_EXPIRED|expired/i);
  });

  it('the root vouches for its own subnet only: not the rest of the private ranges, nor a public address, nor a site', async () => {
    const root = createAuthority('ShellYard test', [HOME]);
    for (const ip of ['192.168.2.10', '10.0.0.5', '172.16.0.1', '8.8.8.8']) {
      const result = await handshake(root, issueServerCertificate(root, [ip]), ip);
      expect(result.authorized, ip).toBe(false);
      expect(result.error, ip).not.toMatch(OTHER_REASONS);
    }
    const site = issueServerCertificate(root, [], new Date(), 30, ['www.example.com']);
    const dns = await handshake(root, site, 'www.example.com');
    expect(dns.authorized).toBe(false);
    expect(dns.error).not.toMatch(OTHER_REASONS);
  });

  it('issues device certificates for client authentication, named under "invalid", for 30 days', () => {
    const now = new Date();
    const root = createAuthority('ShellYard test', [HOME], now);
    const device = issueDeviceCertificate(root, 'ab12cd34ef56', 'Ana’s iPhone', now);
    const x = new X509Certificate(device.cert);
    expect(x.ca).toBe(false);
    expect(x.checkIssued(new X509Certificate(root.cert))).toBe(true);
    expect(x.subject).toBe('CN=Ana’s iPhone');
    expect(x.subjectAltName).toBe('DNS:ab12cd34ef56.device.invalid');
    expect(x.keyUsage).toEqual(['1.3.6.1.5.5.7.3.2']);
    expect(Math.round((new Date(x.validTo).getTime() - now.getTime()) / DAY)).toBe(DEVICE_DAYS);
    expect(device.fingerprint).toBe(x.fingerprint256);
    expect(() => issueDeviceCertificate(root, 'not hex!', 'x')).toThrow();
  });

  it('mutual TLS: a device certificate of the root gets in; none, or one of another root, does not', async () => {
    const root = createAuthority('ShellYard test', [{ ip: '127.0.0.0', prefix: 8 }]);
    const device = issueDeviceCertificate(root, 'ab12cd34', 'Phone');
    const ok = await clientHandshake(root, device);
    expect(ok).toEqual({ accepted: true, peer: device.fingerprint });
    expect((await clientHandshake(root, null)).accepted).toBe(false);
    const stranger = issueDeviceCertificate(createAuthority('Other', [{ ip: '127.0.0.0', prefix: 8 }]), 'ab12cd34', 'Phone');
    expect((await clientHandshake(root, stranger)).accepted).toBe(false);
    const expired = issueDeviceCertificate(root, 'ab12cd34', 'Phone', new Date(Date.now() - 40 * DAY), 30);
    expect((await clientHandshake(root, expired)).accepted).toBe(false);
  });
});
