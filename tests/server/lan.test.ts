import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeLan } from '../../src/server/config.js';
import { deviceCode, deviceName, fingerprintStart } from '../../src/server/lan.js';
import { LanLog } from '../../src/server/lan-log.js';
import { inSubnet, isLanHost, isPrivateIPv4, lanInterfaces, networkOf, parseSubnet, remoteIPv4, subnetOf } from '../../src/server/lan-net.js';
import { LAN_ROUTES, lanLevelFor, levelAllows, promptRefusedForAnswerLevel } from '../../src/server/lan-permissions.js';
import { LanStore } from '../../src/server/lan-store.js';
import { fileDisables, readPhoneAccessPolicy, registryDisables } from '../../src/server/policy.js';
import { DesktopWatch, desktopScript, encodedCommand, ioregShowsLocked, lockedFromReadings } from '../../src/server/screen-lock.js';
import { useTempHome, waitUntil } from '../helpers.js';

const iface = (address: string, cidr: string, internal = false) => ({ address, netmask: '', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal, cidr });

describe('phone access: addresses', () => {
  it('knows the private ranges, without carrier-grade NAT', () => {
    for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.23', '169.254.10.10']) expect(isPrivateIPv4(ip), ip).toBe(true);
    for (const ip of ['100.100.1.1', '172.32.0.1', '8.8.8.8', '127.0.0.1', '192.169.0.1', 'nope', '1.2.3']) expect(isPrivateIPv4(ip), ip).toBe(false);
  });

  it('works out subnets', () => {
    expect(subnetOf('192.168.1.23', 24)).toEqual({ ip: '192.168.1.0', prefix: 24 });
    expect(inSubnet('192.168.1.200', { ip: '192.168.1.0', prefix: 24 })).toBe(true);
    expect(inSubnet('192.168.2.1', { ip: '192.168.1.0', prefix: 24 })).toBe(false);
    expect(parseSubnet('10.20.0.0/16')).toEqual({ ip: '10.20.0.0', prefix: 16 });
    expect(parseSubnet('10.20.0.0/33')).toBeNull();
  });

  it('answers the adapter subnet, never wider than its private range; Tailscale only on its adapter', () => {
    expect(networkOf('Wi-Fi', '192.168.1.23', 24)).toEqual({ ip: '192.168.1.0', prefix: 24 });
    expect(networkOf('Wi-Fi', '192.168.1.23', 8)).toEqual({ ip: '192.168.0.0', prefix: 16 });
    expect(networkOf('Ethernet', '10.4.5.6', 22)).toEqual({ ip: '10.4.4.0', prefix: 22 });
    expect(networkOf('PPP', '10.4.5.6', 32)).toBeNull();
    expect(networkOf('Tailscale', '100.101.1.2', 32)).toEqual({ ip: '100.64.0.0', prefix: 10 });
    expect(networkOf('Wi-Fi', '100.101.1.2', 10)).toBeNull();
    expect(networkOf('Wi-Fi', '8.8.8.8', 24)).toBeNull();
  });

  it('lists the addresses it may listen on, Wi-Fi and Ethernet first', () => {
    const found = lanInterfaces({
      'vEthernet (WSL)': [iface('172.20.0.1', '172.20.0.1/20')],
      'Wi-Fi': [iface('192.168.1.23', '192.168.1.23/24')],
      Loopback: [iface('127.0.0.1', '127.0.0.1/8', true)],
      Tailscale: [iface('100.101.1.2', '100.101.1.2/32')],
      Cellular: [iface('100.70.0.9', '100.70.0.9/10')],
    });
    expect(found.map((a) => [a.name, a.ip, a.subnet])).toEqual([
      ['Wi-Fi', '192.168.1.23', '192.168.1.0/24'],
      ['Tailscale', '100.101.1.2', '100.64.0.0/10'],
      ['vEthernet (WSL)', '172.20.0.1', '172.20.0.0/20'],
    ]);
  });

  it('takes IPv4 senders, mapped or not', () => {
    expect(remoteIPv4('192.168.1.5')).toBe('192.168.1.5');
    expect(remoteIPv4('::ffff:192.168.1.5')).toBe('192.168.1.5');
    expect(remoteIPv4('::1')).toBeNull();
    expect(remoteIPv4(undefined)).toBeNull();
  });

  it('answers an IPv4 Host with its port only, never a name', () => {
    expect(isLanHost('192.168.1.23:7718', 7718)).toBe(true);
    expect(isLanHost('192.168.1.23:7719', 7718)).toBe(false);
    expect(isLanHost('evil.example:7718', 7718)).toBe(false);
    expect(isLanHost('192.168.1.23', 7718)).toBe(false);
    expect(isLanHost(undefined, 7718)).toBe(false);
  });
});

describe('phone access: what a device may do', () => {
  it('lets every device watch, answer and prompt; the rest needs full control; phone access itself never', () => {
    expect(lanLevelFor('GET', '/api/sessions')).toBe('answer');
    expect(lanLevelFor('HEAD', '/api/sessions')).toBe('answer');
    expect(lanLevelFor('POST', '/api/sessions/abc/answer')).toBe('answer');
    expect(lanLevelFor('POST', '/api/sessions/prompt')).toBe('answer');
    expect(lanLevelFor('POST', '/api/sessions')).toBe('full');
    expect(lanLevelFor('POST', '/api/stories/s1/rules')).toBe('full');
    expect(lanLevelFor('PUT', '/api/profiles')).toBe('full');
    for (const [m, p] of [
      ['GET', '/api/lan'],
      ['PUT', '/api/lan'],
      ['POST', '/api/lan/pairing'],
      ['DELETE', '/api/lan/devices/x'],
      ['POST', '/api/errors/e1/reveal'],
      ['POST', '/api/sessions/abc/editor'],
      ['POST', '/api/stories/s1/editor'],
      ['POST', '/api/shutdown'],
      ['GET', '/api/health'],
      ['POST', '/api/hooks/abc'],
      ['GET', '/api/sessions/abc/answer'],
      ['GET', '/api/something-new'],
    ]) {
      expect(lanLevelFor(m!, p!), `${m} ${p}`).toBeNull();
    }
    expect(levelAllows('answer', 'answer')).toBe(true);
    expect(levelAllows('answer', 'full')).toBe(false);
    expect(levelAllows('full', 'full')).toBe(true);
  });

  it('covers every route of the request handler, and nothing it does not know', () => {
    // Every path pattern http.ts matches on: a new endpoint fails this until it is placed here,
    // in the allow-list (lan-permissions.ts), or below as never served to a device.
    const source = readFileSync(join(__dirname, '../../src/server/http.ts'), 'utf8');
    const literal = [...source.matchAll(/path === '(\/api\/[^']*)'/g)].map((m) => m[1]!);
    const known = new Set([
      ...LAN_ROUTES.map((r) => r.path.source),
      // Never served to a device.
      '/api/health',
      '/api/shutdown',
      '/api/lan',
      '/api/lan/pairing',
      '/api/lan/revoke-all',
      '/api/device/register',
      '/api/device/challenge',
      '/api/device/session',
    ]);
    const unplaced = literal.filter((p) => !known.has(p) && !LAN_ROUTES.some((r) => r.path.test(p)));
    expect(unplaced).toEqual([]);
    // The routes with an id in their path. One added or changed here must be placed in the
    // allow-list (or left out of it on purpose) before this list is brought up to date.
    const patterns = [...new Set([...source.matchAll(/\/\^\\\/api\\\/.*?\$\//g)].map((m) => m[0]))];
    expect(patterns).toEqual([
      '/^\\/api\\/hooks\\/([^/]+)$/',
      '/^\\/api\\/status\\/([^/]+)$/',
      '/^\\/api\\/sessions\\/([^/]+)(\\/ack|\\/editor|\\/worktree|\\/answer)?$/',
      '/^\\/api\\/stories\\/([^/]+)(\\/editor|\\/rules)?$/',
      '/^\\/api\\/rules\\/([^/]+)$/',
      '/^\\/api\\/backgrounds\\/([^/]+)$/',
      '/^\\/api\\/sounds\\/([^/]+)$/',
      '/^\\/api\\/schedules\\/([^/]+)(\\/run)?$/',
      '/^\\/api\\/closed\\/([^/]+)(\\/reopen)?$/',
      '/^\\/api\\/recipes\\/[^/]+$/',
      '/^\\/api\\/errors\\/([^/]+)\\/(seen|reveal)$/',
      '/^\\/api\\/lan\\/devices\\/([^/]+)(\\/approve|\\/deny|\\/disconnect)?$/',
    ]);
  });

  it('refuses, to a device that only answers, the prompts Claude Code reads as commands', () => {
    expect(promptRefusedForAnswerLevel('fix the failing test')).toBeNull();
    expect(promptRefusedForAnswerLevel('@src/a.ts explain')).toBeNull();
    for (const p of ['!rm -rf /', '  /permissions', '#remember this', '& do it in the cloud']) expect(promptRefusedForAnswerLevel(p), p).not.toBeNull();
    // Checked on what is typed: control characters are taken out of it, so they cannot hide the first one.
    for (const p of ['\u0001!id', '\u007f/permissions', '\u0085#x', '\u001b!id', '\r\n!id', '​﻿!id', '\u0000 \t&x']) expect(promptRefusedForAnswerLevel(p), JSON.stringify(p)).not.toBeNull();
  });
});

describe('phone access: organization policy', () => {
  const home = useTempHome();

  it('reads the registry value: 0 disables, anything else does not', () => {
    expect(registryDisables('\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\ShellYard\r\n    PhoneAccess    REG_DWORD    0x0\r\n')).toBe(true);
    expect(registryDisables('    PhoneAccess    REG_DWORD    0x1')).toBe(false);
    expect(registryDisables('    PhoneAccess    REG_SZ    false')).toBe(true);
    expect(registryDisables('')).toBe(false);
  });

  it('reads policy.json: false disables; it never turns phone access on', () => {
    expect(fileDisables('{"phoneAccess": false}')).toBe(true);
    expect(fileDisables('{"phoneAccess": 0}')).toBe(true);
    expect(fileDisables('{"phoneAccess": true}')).toBe(false);
    expect(fileDisables('not json')).toBe(false);
  });

  it('is disabled when either source says so', async () => {
    const file = join(home.dir(), 'policy.json');
    expect(await readPhoneAccessPolicy({ platform: 'linux', files: [file] })).toEqual({ disabled: false, source: null });
    writeFileSync(file, '{"phoneAccess": false}');
    expect(await readPhoneAccessPolicy({ platform: 'linux', files: [file] })).toEqual({ disabled: true, source: file });
    const off = await readPhoneAccessPolicy({ platform: 'win32', files: [], registry: async () => '    PhoneAccess    REG_DWORD    0x0' });
    expect(off.disabled).toBe(true);
    expect(off.source).toMatch(/Policies\\ShellYard\\PhoneAccess$/);
  });
});

describe('phone access: screen lock', () => {
  it('on Windows, locked only after two readings in a row (a UAC prompt is not a lock), unlocked at once', () => {
    expect(lockedFromReadings([])).toBeNull();
    expect(lockedFromReadings([true])).toBeNull();
    expect(lockedFromReadings([false, true])).toBeNull();
    expect(lockedFromReadings([true, true])).toBe(true);
    expect(lockedFromReadings([true, false])).toBe(false);
    expect(lockedFromReadings([false])).toBe(false);
  });

  it.runIf(process.platform === 'win32')('the Windows helper runs and reads the input desktop', () => {
    // Its loop cut after the first reading: the sleep replaced by an exit.
    const once = desktopScript(process.pid).replace(/Start-Sleep -Seconds \d+/, 'exit 0');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand(once)], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    expect(r.stdout.trim()).toMatch(/^(locked|unlocked)$/);
  });

  it.runIf(process.platform === 'win32')('the Windows helper ends by itself once ShellYard is gone', () => {
    // A process number nothing has: the helper ends before its first reading.
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand(desktopScript(2 ** 31 - 2))], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('');
  });

  it('a helper that ends without a reading (PowerShell blocked, say) reads as unavailable, and is not started again at once', async () => {
    const clock = { now: 1_000 };
    let started = 0;
    const watch = new DesktopWatch({
      command: () => {
        started++;
        return [process.execPath, ['-e', '']];
      },
      now: () => clock.now,
    });
    expect(watch.locked()).toBeNull();
    await waitUntil(() => watch.locked() === 'unavailable');
    expect(started).toBe(1);
    clock.now += 4 * 60_000;
    expect(watch.locked()).toBe('unavailable');
    expect(started).toBe(1);
    clock.now += 60_000;
    watch.locked();
    expect(started).toBe(2);
    await waitUntil(() => watch.locked() === 'unavailable');
    // Then twice as late.
    clock.now += 5 * 60_000;
    watch.locked();
    expect(started).toBe(2);
    watch.stop();
  });

  it('reads the helper\'s lines as they come', async () => {
    const watch = new DesktopWatch({ command: () => [process.execPath, ['-e', "console.log('unlocked');console.log('locked');console.log('locked');setTimeout(()=>{},20000)"]] });
    try {
      await waitUntil(() => watch.locked() === true);
    } finally {
      watch.stop();
    }
  });

  it('reads ioreg on macOS', () => {
    expect(ioregShowsLocked('"IOConsoleUsers" = ({"CGSSessionScreenIsLocked"=Yes,"kCGSSessionOnConsoleKey"=Yes})')).toBe(true);
    expect(ioregShowsLocked('"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes})')).toBe(false);
  });
});

describe('phone access: what is kept on disk', () => {
  const home = useTempHome();
  const now = () => Date.now();

  it('makes a root per network, constrained to it, and keeps it (user-only)', () => {
    const store = new LanStore({ dir: home.dir, now });
    const a = store.authorityFor({ ip: '192.168.1.0', prefix: 24 });
    expect(a.subnet).toBe('192.168.1.0/24');
    expect(a.name).toMatch(/^ShellYard 192\.168\.1\.0\/24 [0-9a-f]{8}$/);
    expect(store.authorityFor({ ip: '192.168.1.0', prefix: 24 }).id).toBe(a.id);
    const b = store.authorityFor({ ip: '10.0.0.0', prefix: 16 });
    expect(b.id).not.toBe(a.id);
    const again = new LanStore({ dir: home.dir, now });
    expect(again.authority(a.id)?.cert).toBe(a.cert);
    expect(JSON.parse(readFileSync(join(home.dir(), 'lan-ca.json'), 'utf8')).version).toBe(2);
    if (process.platform !== 'win32') {
      const { statSync } = require('node:fs') as typeof import('node:fs');
      expect(statSync(join(home.dir(), 'lan-ca.json')).mode & 0o777).toBe(0o600);
    }
  });

  it('removes what earlier versions kept: the bearer token and the unconstrained root', () => {
    mkdirSync(home.dir(), { recursive: true });
    writeFileSync(join(home.dir(), 'lan.json'), JSON.stringify({ token: 'a'.repeat(64) }));
    writeFileSync(join(home.dir(), 'lan-ca.json'), JSON.stringify({ name: 'ShellYard on HOST', cert: 'x', key: 'y' }));
    new LanStore({ dir: home.dir, now });
    expect(existsSync(join(home.dir(), 'lan.json'))).toBe(false);
    expect(existsSync(join(home.dir(), 'lan-ca.json'))).toBe(false);
  });

  it('keeps devices of known roots, and drops them with their root', () => {
    const store = new LanStore({ dir: home.dir, now });
    const a = store.authorityFor({ ip: '192.168.1.0', prefix: 24 });
    const device = { id: 'd1', name: 'Phone', authorityId: a.id, fingerprint: 'AA', publicKey: 'k', fullControl: false, createdAt: 1, expiresAt: Date.now() + 1000, lastSeenAt: null, lastIp: null };
    store.putDevice(device);
    store.putDevice({ ...device, id: 'd2', authorityId: 'gone' });
    const again = new LanStore({ dir: home.dir, now });
    expect(again.devices().map((d) => d.id)).toEqual(['d1']);
    expect(again.removeDevice('d1')).toBe(true);
    expect(again.removeDevice('d1')).toBe(false);
  });
});

describe('phone access: log and helpers', () => {
  const home = useTempHome();

  it('keeps the log across restarts, newest first', () => {
    const file = join(home.dir(), 'lan-log.jsonl');
    mkdirSync(home.dir(), { recursive: true });
    let t = 1000;
    const log = new LanLog({ file, now: () => t++ });
    log.add({ device: 'Phone', ip: '192.168.1.5', action: 'Connected' });
    log.add({ device: null, ip: null, action: 'Switched off' });
    const again = new LanLog({ file, now: () => t });
    expect(again.recent().map((e) => e.action)).toEqual(['Switched off', 'Connected']);
    expect(again.recent()[1]).toEqual({ at: 1000, device: 'Phone', ip: '192.168.1.5', action: 'Connected' });
  });

  it('names devices safely, and shows codes both sides can compare', () => {
    expect(deviceName('  Ana’s iPhone\u0007 ')).toBe('Ana’s iPhone');
    expect(deviceName('')).toBe('Phone');
    expect(deviceName(42)).toBe('Phone');
    expect(deviceName('x'.repeat(100))).toHaveLength(40);
    expect(deviceCode(Buffer.from('key').toString('base64'))).toMatch(/^\d{3} \d{3}$/);
    expect(fingerprintStart('AB:CD:EF:01:23:45:67:89:AA:BB')).toBe('AB CD EF 01 23 45 67 89');
  });

  it('reads the idle time and port from config, and drops an "enabled" left by an earlier version', () => {
    expect(normalizeLan({ enabled: true, port: 7800, idleMinutes: 15 })).toEqual({ port: 7800, idleMinutes: 15 });
    expect(normalizeLan({ port: 80, idleMinutes: 0 })).toEqual({ port: 7718, idleMinutes: 30 });
    expect(normalizeLan(undefined)).toEqual({ port: 7718, idleMinutes: 30 });
  });
});
