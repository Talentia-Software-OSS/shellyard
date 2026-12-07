import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { pkcs12, pkcs12Kdf } from '../../src/server/pkcs12.js';
import { createAuthority, issueDeviceCertificate } from '../../src/server/x509.js';

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('pkcs12', () => {
  const authority = createAuthority('ShellYard test', [{ ip: '192.168.1.0', prefix: 24 }]);
  const device = issueDeviceCertificate(authority, 'ab12cd34', "Ana's phone");

  it('derives keys as RFC 7292 says (vector from the OpenSSL test suite)', () => {
    // pkcs12 KDF, SHA-1, password "smeg", salt 0A58CF64530D823F, 1 iteration, ID 1, 24 bytes.
    const pw = Buffer.from('0073006d006500670000', 'hex');
    const salt = Buffer.from('0A58CF64530D823F', 'hex');
    expect(pkcs12Kdf(pw, salt, 1, 1, 24).toString('hex').toUpperCase()).toBe('8AAAE6297B6CB04642AB5B077851284EB7128F1A2A7FBCA3');
    expect(pkcs12Kdf(pw, salt, 2, 1, 8).toString('hex').toUpperCase()).toBe('79993DFE048D3B76');
  });

  it('is read by Node with the password, and refused without it', () => {
    const file = pkcs12({ certPem: device.cert, keyPem: device.key, password: 'K7QM-4PXA', friendlyName: "Ana's phone" });
    expect(() => createSecureContext({ pfx: file, passphrase: 'K7QM-4PXA' })).not.toThrow();
    expect(() => createSecureContext({ pfx: file, passphrase: 'wrong' })).toThrow();
  });

  it.runIf(hasOpenssl())('is read by OpenSSL, with the certificate and key that go together', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shellyard-p12-'));
    try {
      const path = join(dir, 'device.p12');
      writeFileSync(path, pkcs12({ certPem: device.cert, keyPem: device.key, password: 'pw-1234', friendlyName: 'Phone' }));
      const out = execFileSync('openssl', ['pkcs12', '-in', path, '-passin', 'pass:pw-1234', '-nodes', '-info'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      expect(out).toContain('-----BEGIN CERTIFICATE-----');
      expect(out).toContain('-----BEGIN PRIVATE KEY-----');
      expect(out).toContain('friendlyName: Phone');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
