import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { LanInfo } from '../../src/shared/types.js';
import { PhoneAccessPanel, type PhoneActions } from '../../src/web/components/PhoneDialog.js';
import { ApprovalPrompt, LanNotices, PhoneScreen } from '../../src/web/components/PhoneScreens.js';

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const none = (): void => undefined;
const actions: PhoneActions = { setEnabled: none, startPairing: none, cancelPairing: none, setFullControl: none, disconnect: none, remove: none, removeAll: none };

function info(patch: Partial<LanInfo> = {}): LanInfo {
  return {
    enabled: false,
    address: null,
    port: 7718,
    addresses: [{ name: 'Wi-Fi', ip: '192.168.1.23', subnet: '192.168.1.0/24' }],
    clients: 0,
    disabledByPolicy: false,
    stoppedBecause: null,
    pending: [],
    revision: 1,
    devices: [],
    pairing: null,
    root: null,
    idleMinutes: 30,
    log: [],
    ...patch,
  };
}

const panel = (i: LanInfo | null): string => renderToStaticMarkup(createElement(PhoneAccessPanel, { info: i, busy: false, error: null, now: NOW, actions }));
const text = (html: string): string =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');

describe('the Phone access dialog', () => {
  it('disabled by a policy, says so and offers nothing', () => {
    const html = panel(info({ disabledByPolicy: true }));
    expect(text(html)).toContain('Phone access is disabled by your organization.');
    expect(html).not.toContain('Switch on');
    expect(html).not.toContain('Add device');
  });

  it('off: picks the network, and switches on only once the network is said to be trusted', () => {
    const html = panel(info({ stoppedBecause: 'idle' }));
    expect(text(html)).toContain('It switched itself off after 30 minutes without use.');
    expect(text(html)).toContain('Wi-Fi · 192.168.1.23 (192.168.1.0/24)');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Switch on<\/button>/);
    expect(text(html)).toContain('I trust this network');
    // Gone: the link that carried the key.
    expect(html).not.toContain('Copy link');
    expect(html).not.toContain('New link');
  });

  it('on: says where, adds a device, lists the devices with their controls, and the firewall rule for the two ports', () => {
    const html = panel(
      info({
        enabled: true,
        address: { name: 'Wi-Fi', ip: '192.168.1.23', subnet: '192.168.1.0/24' },
        clients: 1,
        devices: [
          { id: 'd1', name: 'Ana’s phone', fullControl: false, network: '192.168.1.0/24', createdAt: NOW - 86_400_000, expiresAt: NOW + 29 * 86_400_000, lastSeenAt: NOW - 120_000, lastIp: '192.168.1.40', connections: 1 },
        ],
        log: [{ at: NOW - 60_000, device: 'Ana’s phone', ip: '192.168.1.40', action: 'Allowed once in "work"' }],
      }),
    );
    const t = text(html);
    expect(t).toContain('https://192.168.1.23:7718');
    expect(t).toContain('1 connected now.');
    expect(t).toContain('Add device');
    expect(t).toContain('Ana’s phone');
    expect(t).toContain('seen 2 min ago from 192.168.1.40 · expires in 29 days');
    expect(t).toContain('Full control');
    expect(t).toContain('Disconnect');
    expect(t).toContain('Remove all devices…');
    expect(t).toContain('Allowed once in "work"');
    expect(t).toContain('-LocalPort 7718-7719 -Profile Private');
  });

  it('pairing: the QR code and the fingerprint to compare; the password stays hidden until they match', () => {
    const html = panel(
      info({
        enabled: true,
        address: { name: 'Wi-Fi', ip: '192.168.1.23', subnet: '192.168.1.0/24' },
        root: { name: 'ShellYard 192.168.1.0/24 ab12cd34', fingerprint: 'AA:BB', fingerprintStart: 'AA BB CC DD EE FF 00 11' },
        pairing: { deviceId: 'd2', name: 'Tablet', url: 'https://192.168.1.23:7719/pair?c=x', password: 'ABCD-EFGH', downloaded: false, expiresAt: NOW + 245_000 },
      }),
    );
    const t = text(html);
    expect(html).toContain('QR code of the pairing page for Tablet');
    expect(t).toContain('AA BB CC DD EE FF 00 11');
    expect(t).toContain('The device shows the same');
    expect(t).not.toContain('ABCD-EFGH');
    expect(t).toContain('Ends in 4:05');
    expect(t).toContain('Cancel');
    expect(t).not.toContain('Add device');
  });
});

describe('the phone, until it is in', () => {
  const screen = (phone: Parameters<typeof PhoneScreen>[0]['phone']): string => text(renderToStaticMarkup(createElement(PhoneScreen, { phone })));

  it('waiting: shows its code, to compare with the computer', () => {
    const t = screen({ stage: 'waiting', code: '123 456' });
    expect(t).toContain('Allow this device on the computer');
    expect(t).toContain('123 456');
  });

  it('refused, unreachable, pairing over: says what to do', () => {
    expect(screen({ stage: 'refused', why: 'not-paired' })).toContain('This device is not allowed in');
    expect(screen({ stage: 'refused', why: 'pairing-over' })).toContain('This pairing no longer works');
    expect(screen({ stage: 'unreachable' })).toContain('The computer does not answer');
    expect(screen({ stage: 'starting' })).toContain('Connecting');
  });
});

describe('on the computer', () => {
  it('a device asking in: its name, address and code, Deny and Allow, full control off unless ticked', () => {
    const html = renderToStaticMarkup(createElement(ApprovalPrompt, { device: { id: 'd1', name: 'Ana’s phone', ip: '192.168.1.40', code: '654 321' }, busy: false, onAnswer: none }));
    const t = text(html);
    expect(t).toContain('Ana’s phone wants to connect (192.168.1.40)');
    expect(t).toContain('654 321');
    expect(html).toMatch(/<input type="checkbox"\/>/);
    expect(t).toContain('Deny');
    expect(t).toContain('Allow');
    expect(html).toContain('role="alertdialog"');
  });

  it('a notice per connection with Disconnect; nothing when none', () => {
    const event = { kind: 'connected' as const, deviceId: 'd1', name: 'Ana’s phone', ip: '192.168.1.40', at: NOW };
    const t = text(renderToStaticMarkup(createElement(LanNotices, { events: [event], onDisconnect: none, onDismiss: none })));
    expect(t).toContain('Ana’s phone connected through phone access from 192.168.1.40.');
    expect(t).toContain('Disconnect');
    expect(renderToStaticMarkup(createElement(LanNotices, { events: [], onDisconnect: none, onDismiss: none }))).toBe('');
  });
});
