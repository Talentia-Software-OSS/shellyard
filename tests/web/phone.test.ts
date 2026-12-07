import { describe, expect, it } from 'vitest';
import { expiryText, firewallCommand, lastSeenText, onPhoneLink, qrPath, stopReasonText, timeLeft } from '../../src/web/phone.js';

describe('onPhoneLink', () => {
  it('is true for a page opened by an IP address of the network', () => {
    expect(onPhoneLink('192.168.1.23')).toBe(true);
    expect(onPhoneLink('10.0.0.5')).toBe(true);
  });
  it('is false on this computer: its page name, or loopback', () => {
    expect(onPhoneLink(`${'a'.repeat(32)}.localhost`)).toBe(false);
    expect(onPhoneLink('127.0.0.1')).toBe(false);
    expect(onPhoneLink('localhost')).toBe(false);
  });
});

describe('qrPath', () => {
  it('draws a square code with its three finder patterns', () => {
    const { size, d } = qrPath(`http://192.168.1.23:7718/#token=${'0123456789abcdef'.repeat(4)}`);
    // Version 1 is 21 modules; every version adds 4.
    expect(size).toBeGreaterThanOrEqual(21);
    expect((size - 21) % 4).toBe(0);
    // The corners of the three finder patterns are dark; the fourth corner is not one.
    expect(d).toContain('M0 0h1v1h-1z');
    expect(d).toContain(`M${size - 1} 0h1v1h-1z`);
    expect(d).toContain(`M0 ${size - 1}h1v1h-1z`);
  });
  it('gives the same drawing for the same text, another for another', () => {
    expect(qrPath('a').d).toBe(qrPath('a').d);
    expect(qrPath('a').d).not.toBe(qrPath('b').d);
  });
});

describe('phone access in words', () => {
  it('says why it switched itself off', () => {
    expect(stopReasonText('idle', 30)).toBe('It switched itself off after 30 minutes without use.');
    expect(stopReasonText('locked', 30)).toContain('locked');
    expect(stopReasonText('network', 30)).toContain('changed networks');
    expect(stopReasonText('policy', 30)).toContain('policy');
    expect(stopReasonText(null, 30)).toBeNull();
  });
  it('suggests a firewall rule for its two ports, on private networks only', () => {
    expect(firewallCommand(7718)).toBe('New-NetFirewallRule -DisplayName "ShellYard phone access" -Direction Inbound -Protocol TCP -LocalPort 7718-7719 -Profile Private -Action Allow');
  });
  it('counts down, and tells when a device was seen and when it expires', () => {
    expect(timeLeft(1_000 + 245_000, 1_000)).toBe('4:05');
    expect(timeLeft(0, 5_000)).toBe('0:00');
    expect(lastSeenText(null, 0)).toBe('never connected');
    expect(lastSeenText(0, 30_000)).toBe('seen just now');
    expect(lastSeenText(0, 5 * 60_000)).toBe('seen 5 min ago');
    expect(lastSeenText(0, 3 * 3_600_000)).toBe('seen 3 h ago');
    expect(lastSeenText(0, 2 * 86_400_000)).toBe('seen 2 d ago');
    expect(expiryText(86_400_000, 0)).toBe('expires tomorrow');
    expect(expiryText(10 * 86_400_000, 0)).toBe('expires in 10 days');
    expect(expiryText(0, 1)).toBe('expired: pair it again');
  });
});
