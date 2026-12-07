import { X509Certificate } from 'node:crypto';
import { Agent } from 'node:https';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LanInfo } from '../../src/shared/types.js';
import { useTempHome, waitUntil } from '../helpers.js';
import { IP, Phone, startFixture, tlsCall, wifi, type Fixture } from './lan-fixture.js';

describe('phone access over mutual TLS', () => {
  const home = useTempHome();
  let f: Fixture;

  beforeEach(async () => {
    f = await startFixture(home);
  });

  afterEach(async () => {
    await f.close();
  });

  const on = async (): Promise<LanInfo> => {
    const r = await f.local('PUT', '/api/lan', { enabled: true });
    expect(r.status).toBe(200);
    return r.json() as LanInfo;
  };

  /** Whether a TLS handshake with this identity completes and gets an answer. */
  const handshake = (id: { pfx?: Buffer; passphrase?: string } = {}): Promise<string> =>
    tlsCall({ port: f.lan.port(), method: 'GET', path: '/', ca: f.ca(), id }).then(
      (r) => `answered ${r.status}`,
      (e: NodeJS.ErrnoException) => `refused ${e.code ?? e.message}`,
    );

  it('is off at first, and on only on the address picked, with a root for that network', async () => {
    expect((await f.info()).enabled).toBe(false);
    const info = await on();
    expect(info.enabled).toBe(true);
    expect(info.address).toEqual({ name: 'Wi-Fi', ip: IP, subnet: '127.0.0.0/8' });
    expect(info.root?.name).toMatch(/^ShellYard 127\.0\.0\.0\/8 [0-9a-f]{8}$/);
    expect(info.root?.fingerprintStart).toMatch(/^([0-9A-F]{2} ){7}[0-9A-F]{2}$/);
    expect((f.lanServer.address() as { address: string }).address).toBe(IP);
    const bad = await f.local('PUT', '/api/lan', { enabled: true, address: '10.9.9.9' });
    expect(bad.status).toBe(409); // not an address of this computer
  });

  it('gives no handshake at all without a device certificate', async () => {
    await on();
    expect(await handshake()).toMatch(/^refused/);
    // Nor to plain HTTP.
    const plain = await new Promise<string>((resolve) => {
      const s = netConnect(f.lan.port(), IP, () => s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
      let got = '';
      s.on('data', (d) => (got += String(d)));
      s.on('close', () => resolve(got));
      s.on('error', () => resolve(got));
    });
    expect(plain).not.toContain('ShellYard');
  });

  it('refuses a sender outside the network before TLS starts', async () => {
    // Listening on 127.0.0.1, but the network is 10.0.0.0/8: this computer itself is outside it.
    f.interfaces.list = [{ ...wifi({ ip: '10.0.0.0', prefix: 8 }) }];
    await on();
    const result = await new Promise<string>((resolve) => {
      const s = tlsConnect({ host: IP, port: f.lan.port(), ca: f.ca(), checkServerIdentity: () => undefined });
      s.on('secureConnect', () => resolve('handshake'));
      s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
    });
    expect(result).not.toBe('handshake');
  });

  describe('pairing', () => {
    it('serves the pairing page, the root and the device file (once) with the code only', async () => {
      await on();
      const info = (await f.local('POST', '/api/lan/pairing', { name: 'Ana’s phone' })).json() as LanInfo;
      const pairing = info.pairing!;
      expect(pairing.name).toBe('Ana’s phone');
      expect(pairing.password).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const url = new URL(pairing.url);
      expect(url.hostname).toBe(IP);
      const code = url.searchParams.get('c')!;
      const port = Number(url.port);
      const get = (path: string, host?: string) => tlsCall({ port, method: 'GET', path, ca: f.ca(), host });

      const page = await get(`/pair?c=${code}`);
      expect(page.status).toBe(200);
      expect(page.text).toContain('Ana’s phone');
      expect(page.text).toContain(`#pair=${code}`);
      expect(page.text).not.toContain(pairing.password);
      expect(String(page.headers['content-security-policy'])).toContain("default-src 'none'");
      expect((await get('/pair?c=' + 'f'.repeat(32))).status).toBe(404);
      expect((await get(`/pair?c=${code}`, `evil.example:${port}`)).status).toBe(403);

      const root = await get(`/root.crt?c=${code}`);
      expect(root.headers['content-type']).toBe('application/x-x509-ca-cert');
      expect(new X509Certificate(root.body).fingerprint256).toBe(info.root!.fingerprint);

      const file = await get(`/device.p12?c=${code}`);
      expect(file.status).toBe(200);
      expect(file.headers['content-type']).toBe('application/x-pkcs12');
      expect((await get(`/device.p12?c=${code}`)).status).toBe(410);
      expect((await f.info()).pairing?.downloaded).toBe(true);
    });

    it('closes the pairing page after its few minutes, and the pairing after ten', async () => {
      await on();
      const pairing = ((await f.local('POST', '/api/lan/pairing', { name: 'P' })).json() as LanInfo).pairing!;
      const url = new URL(pairing.url);
      f.clock.now += 5 * 60_000 + 1;
      await f.lan.checkNow();
      await expect(tlsCall({ port: Number(url.port), method: 'GET', path: `/pair${url.search}`, ca: f.ca() })).rejects.toThrow();
      expect((await f.info()).pairing).not.toBeNull();
      f.clock.now += 5 * 60_000;
      await f.lan.checkNow();
      expect((await f.info()).pairing).toBeNull();
    });

    it('answers a request it cannot read with 400, and keeps serving', async () => {
      await on();
      const pairing = ((await f.local('POST', '/api/lan/pairing', { name: 'P' })).json() as LanInfo).pairing!;
      const url = new URL(pairing.url);
      const port = Number(url.port);
      const raw = await new Promise<string>((resolve, reject) => {
        const s = tlsConnect({ host: IP, port, ca: f.ca(), checkServerIdentity: () => undefined }, () => s.write(`GET // HTTP/1.1\r\nHost: ${IP}:${port}\r\n\r\n`));
        let got = '';
        s.on('data', (d) => {
          got += String(d);
          if (got.includes('\r\n\r\n')) s.destroy();
        });
        s.on('close', () => resolve(got));
        s.on('error', reject);
      });
      expect(raw).toMatch(/^HTTP\/1\.1 400 /);
      expect((await tlsCall({ port, method: 'GET', path: `/pair${url.search}`, ca: f.ca() })).status).toBe(200);
    });

    it('a pairing that ends as another starts leaves the new one alone', async () => {
      await on();
      await f.local('POST', '/api/lan/pairing', { name: 'Old' });
      f.clock.now += 10 * 60_000 + 1;
      // "Add device" is queued first; the check that finds the old pairing expired, after it.
      await Promise.all([f.lan.startPairing('New'), f.lan.checkNow()]);
      expect((await f.info()).pairing?.name).toBe('New');
    });

    it('a connection held open on the pairing page holds up neither the pairing nor switching off', async () => {
      await on();
      const stuck = async (port: number): Promise<{ closed: () => boolean }> => {
        const s = netConnect(port, IP);
        await new Promise<void>((r) => s.on('connect', () => r()));
        let closed = false;
        s.on('close', () => (closed = true));
        s.on('error', () => undefined);
        return { closed: () => closed };
      };
      const pairing = ((await f.local('POST', '/api/lan/pairing', { name: 'P' })).json() as LanInfo).pairing!;
      const url = new URL(pairing.url);
      const code = url.searchParams.get('c')!;
      const file = await tlsCall({ port: Number(url.port), method: 'GET', path: `/device.p12?c=${code}`, ca: f.ca() });
      const first = await stuck(Number(url.port));
      const phone = new Phone(f);
      phone.id = { pfx: file.body, passphrase: pairing.password };
      expect((await phone.call('POST', '/api/device/register', { body: { code, publicKey: phone.publicKey }, token: null })).status).toBe(200);
      // Its page closes once it has registered: the connection held open there is cut, not waited on.
      let t0 = Date.now();
      expect((await f.local('POST', `/api/lan/devices/${pairing.deviceId}/approve`, { fullControl: false })).status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1500);
      await waitUntil(first.closed, 1000);
      expect((await phone.session()).status).toBe(200);

      // Switching off with a pairing page open and a connection held on it: the device's page is cut at once.
      const next = ((await f.local('POST', '/api/lan/pairing', { name: 'Q' })).json() as LanInfo).pairing!;
      const second = await stuck(Number(new URL(next.url).port));
      const { ws } = await phone.socket();
      let wsClosed = false;
      ws.on('close', () => (wsClosed = true));
      t0 = Date.now();
      expect((await f.local('PUT', '/api/lan', { enabled: false })).status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1500);
      await waitUntil(() => wsClosed && second.closed(), 1000);
    });

    it('a device waits for the computer; both show the same code; then it gets a session', async () => {
      await on();
      const phone = new Phone(f);
      const { code } = await phone.pair('Phone', null);
      const status = await f.info();
      expect(status.pending).toEqual([{ id: phone.deviceId, name: 'Phone', ip: IP, code }]);
      // Its certificate opens the page's files, nothing more, until allowed in.
      expect((await phone.call('GET', '/', { token: null })).status).toBe(200);
      expect((await phone.session()).status).toBe(202);
      expect((await phone.call('GET', '/api/sessions', { token: null })).status).toBe(401);

      expect((await f.local('POST', `/api/lan/devices/${phone.deviceId}/approve`, { fullControl: false })).status).toBe(200);
      const s = await phone.session();
      expect(s.status).toBe(200);
      expect(s.json()).toMatchObject({ level: 'answer', name: 'Phone' });
      expect((await phone.call('GET', '/api/sessions')).status).toBe(200);
      const info = await f.info();
      expect(info.pending).toEqual([]);
      expect(info.devices.map((d) => [d.name, d.fullControl, d.network])).toEqual([['Phone', false, '127.0.0.0/8']]);
    });

    it('refused on the computer, the device gets nothing, its certificate included', async () => {
      await on();
      const phone = new Phone(f);
      await phone.pair('Stranger', null);
      expect((await f.local('POST', `/api/lan/devices/${phone.deviceId}/deny`, {})).status).toBe(200);
      expect(await handshake(phone.id)).toMatch(/^refused/);
      expect((await f.info()).devices).toEqual([]);
    });

    it('a register with the wrong code, or a key that is not P-256, is refused', async () => {
      await on();
      const phone = new Phone(f);
      const started = (await f.local('POST', '/api/lan/pairing', { name: 'P' })).json() as LanInfo;
      const url = new URL(started.pairing!.url);
      const file = await tlsCall({ port: Number(url.port), method: 'GET', path: `/device.p12${url.search}`, ca: f.ca() });
      phone.id = { pfx: file.body, passphrase: started.pairing!.password };
      expect((await phone.call('POST', '/api/device/register', { body: { code: 'a'.repeat(32), publicKey: phone.publicKey }, token: null })).status).toBe(403);
      expect((await phone.call('POST', '/api/device/register', { body: { code: url.searchParams.get('c'), publicKey: 'bm90IGEga2V5' }, token: null })).status).toBe(400);
      expect((await phone.call('POST', '/api/device/register', { body: { code: url.searchParams.get('c'), publicKey: phone.publicKey }, token: null, origin: 'https://evil.example' })).status).toBe(403);
    });
  });

  describe('a paired device', () => {
    it('watches and answers, and is refused the rest', async () => {
      await on();
      const phone = new Phone(f);
      await phone.pair();
      const session = (await f.local('POST', '/api/sessions', { profileId: 'builtin-node', name: 'work' })).json();
      expect((await phone.call('GET', '/api/sessions')).json().map((s: { name: string }) => s.name)).toEqual(['work']);
      expect((await phone.call('POST', '/api/sessions', { body: { profileId: 'builtin-node' } })).status).toBe(403);
      expect((await phone.call('POST', `/api/sessions/${session.id}/answer`, { body: { requestId: 'r1', choice: 'area' } })).status).toBe(403);
      expect((await phone.call('POST', `/api/sessions/${session.id}/answer`, { body: { requestId: 'r1', choice: 'once' } })).status).toBe(409);
      expect((await phone.call('POST', '/api/sessions/prompt', { body: { ids: [session.id], prompt: '!whoami' } })).status).toBe(403);
      // Control characters are taken out of what is typed: they cannot hide a "!" from the check.
      for (const prompt of ['\u0001!whoami', '\u007f/permissions', '\u0085#x']) {
        expect((await phone.call('POST', '/api/sessions/prompt', { body: { ids: [session.id], prompt } })).status, JSON.stringify(prompt)).toBe(403);
      }
      expect((await phone.call('POST', '/api/sessions/prompt', { body: { ids: [session.id], prompt: 'hello' } })).status).toBe(200);
      for (const [m, p] of [
        ['GET', '/api/lan'],
        ['PUT', '/api/lan'],
        ['POST', '/api/lan/pairing'],
        ['POST', '/api/errors/x/reveal'],
        ['GET', '/api/folders'],
        ['GET', '/api/conversations'],
      ] as const) {
        expect((await phone.call(m, p, { body: m === 'GET' ? undefined : {} })).status, `${m} ${p}`).toBe(403);
      }
      for (const p of ['/api/health', '/api/hooks/x', '/api/status/x', '/api/shutdown']) {
        expect((await phone.call(p === '/api/health' ? 'GET' : 'POST', p, { body: p === '/api/health' ? undefined : {} })).status, p).toBe(404);
      }
      // Its page's CSP names the secure WebSocket of the address it used.
      expect(String((await phone.call('GET', '/')).headers['content-security-policy'])).toContain(`connect-src 'self' wss://${IP}:${phone.port()};`);
    });

    it('with full control switched on for it, may do what the page here does, phone access aside', async () => {
      await on();
      const phone = new Phone(f);
      await phone.pair('Mine', { fullControl: true });
      expect((await phone.session()).json().level).toBe('full');
      expect((await phone.call('POST', '/api/sessions', { body: { profileId: 'builtin-node' } })).status).toBe(201);
      expect((await phone.call('PUT', '/api/lan', { body: { enabled: false } })).status).toBe(403);
      // Switched off again on the computer: its session is cut, and the next one only answers.
      expect((await f.local('PATCH', `/api/lan/devices/${phone.deviceId}`, { fullControl: false })).status).toBe(200);
      expect((await phone.session()).json().level).toBe('answer');
      expect((await phone.call('POST', '/api/sessions', { body: { profileId: 'builtin-node' } })).status).toBe(403);
    });

    it('a copy of its certificate file opens nothing without its key', async () => {
      await on();
      const phone = new Phone(f);
      await phone.pair();
      const copy = new Phone(f);
      copy.id = phone.id;
      expect((await copy.session()).status).toBe(403);
      // Nor does its session token over another connection's certificate.
      const other = new Phone(f);
      await other.pair('Other');
      expect((await other.call('GET', '/api/sessions', { token: phone.token })).status).toBe(401);
    });

    it('removed on the computer: its open connection is cut and it gets no handshake again', async () => {
      await on();
      const phone = new Phone(f);
      await phone.pair();
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      expect((await phone.call('GET', '/api/sessions', { agent })).status).toBe(200);
      expect((await f.local('DELETE', `/api/lan/devices/${phone.deviceId}`)).status).toBe(200);
      await expect(phone.call('GET', '/api/sessions', { agent })).rejects.toThrow();
      expect(await handshake(phone.id)).toMatch(/^refused/);
      agent.destroy();
    });

    it('"Remove all devices" cuts every device, keep-alive connections included', async () => {
      await on();
      const a = new Phone(f);
      await a.pair('A');
      const b = new Phone(f);
      await b.pair('B');
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      expect((await a.call('GET', '/api/sessions', { agent })).status).toBe(200);
      expect((await f.local('POST', '/api/lan/revoke-all', {})).status).toBe(200);
      await expect(a.call('GET', '/api/sessions', { agent })).rejects.toThrow();
      expect(await handshake(b.id)).toMatch(/^refused/);
      expect((await f.info()).devices).toEqual([]);
      agent.destroy();
    });

    it('cannot push another device\'s challenges or sessions out by asking for many', async () => {
      await on();
      const a = new Phone(f);
      await a.pair('A');
      const b = new Phone(f);
      await b.pair('B');
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const challenge = async (p: Phone): Promise<string> => (await p.call('POST', '/api/device/challenge', { body: {}, token: null, agent: p === b ? agent : undefined })).json().nonce;
      const nonceOfA = await challenge(a);
      const flood: string[] = [];
      for (let i = 0; i < 210; i++) flood.push(await challenge(b));
      const session = (p: Phone, nonce: string) => p.call('POST', '/api/device/session', { body: { nonce, signature: p.sign(nonce) }, token: null, agent: p === b ? agent : undefined });
      expect((await session(a, nonceOfA)).status).toBe(200);
      // Its own oldest went; its newest still work.
      expect((await session(b, flood[0]!)).status).toBe(403);
      expect((await session(b, flood.at(-1)!)).status).toBe(200);

      // Sessions too: past the cap, a device's oldest ends, and nobody else's.
      const tokens: string[] = [];
      for (let i = 0; i < 20; i++) tokens.push((await session(b, await challenge(b))).json().token);
      expect((await b.call('GET', '/api/sessions', { token: tokens[0], agent })).status).toBe(401);
      expect((await b.call('GET', '/api/sessions', { token: tokens.at(-1)!, agent })).status).toBe(200);
      expect((await a.call('GET', '/api/sessions')).status).toBe(200);
      agent.destroy();
    });

    it('is written to the log with what it did', async () => {
      await on();
      const phone = new Phone(f);
      await phone.pair('Logged');
      const session = (await f.local('POST', '/api/sessions', { profileId: 'builtin-node', name: 'work' })).json();
      await phone.call('POST', '/api/sessions/prompt', { body: { ids: [session.id], prompt: 'hello' } });
      const log = (await f.info()).log.map((e) => `${e.device ?? '-'}: ${e.action}`);
      expect(log).toContain('Logged: Allowed in, to watch and answer');
      expect(log).toContain('-: Pairing started for "Logged"');
    });
  });

  describe('switching itself off', () => {
    it('after the idle time without use', async () => {
      await on();
      f.clock.now += 29 * 60_000;
      await f.lan.checkNow();
      expect(f.lan.enabled).toBe(true);
      f.clock.now += 2 * 60_000;
      await f.lan.checkNow();
      const info = await f.info();
      expect(info.enabled).toBe(false);
      expect(info.stoppedBecause).toBe('idle');
    });

    it('when the computer locks, when the network changes, when a policy forbids it', async () => {
      await on();
      f.locked.value = true;
      await f.lan.checkNow();
      expect((await f.info()).stoppedBecause).toBe('locked');
      f.locked.value = false;

      await on();
      f.interfaces.list = [{ ...wifi(), subnet: '127.0.0.0/16', network: { ip: '127.0.0.0', prefix: 16 } }];
      await f.lan.checkNow();
      expect((await f.info()).stoppedBecause).toBe('network');
      f.interfaces.list = [wifi()];

      await on();
      f.policy.disabled = true;
      f.clock.now += 61_000;
      await f.lan.checkNow();
      const info = await f.info();
      expect(info.stoppedBecause).toBe('policy');
      expect(info.disabledByPolicy).toBe(true);
      const refused = await f.local('PUT', '/api/lan', { enabled: true });
      expect(refused.status).toBe(403);
      expect(refused.json().error).toMatch(/disabled by your organization/);
    });

    it('says once in its log when the lock of this computer cannot be read', async () => {
      await on();
      f.locked.value = 'unavailable';
      await f.lan.checkNow();
      await f.lan.checkNow();
      const info = await f.info();
      expect(info.enabled).toBe(true);
      expect(info.log.filter((e) => /screen lock cannot be read/.test(e.action))).toHaveLength(1);
    });

    it('renews its own certificate before it expires, while in use', async () => {
      await on();
      const phone = new Phone(f);
      await phone.pair();
      const servedFrom = (): Promise<number> =>
        new Promise((resolve, reject) => {
          // Not checking the server here: its new certificate starts on the test's clock, in the future.
          const s = tlsConnect({ host: IP, port: f.lan.port(), ...phone.id, rejectUnauthorized: false }, () => {
            resolve(new Date(s.getPeerCertificate().valid_from).getTime());
            s.destroy();
          });
          s.on('error', reject);
        });
      const first = await servedFrom();
      f.clock.now += 29 * 24 * 60 * 60_000 + 60_000;
      f.lan.noteActivity(phone.deviceId, IP);
      await f.lan.checkNow();
      expect(f.lan.enabled).toBe(true);
      const renewed = await servedFrom();
      expect(renewed - first).toBeGreaterThan(28 * 24 * 60 * 60_000);
    });

    it('switching off does not wait on a connection stuck before its handshake', async () => {
      await on();
      const idle = netConnect(f.lan.port(), IP);
      await new Promise<void>((r) => idle.on('connect', () => r()));
      let closed = false;
      idle.on('close', () => (closed = true));
      idle.on('error', () => undefined);
      const t0 = Date.now();
      expect((await f.local('PUT', '/api/lan', { enabled: false })).status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1500);
      await waitUntil(() => closed, 2000);
    });

    it('quick on, off, pairing, remove-all sequences end in a consistent state', async () => {
      const steps = await Promise.allSettled([
        f.local('PUT', '/api/lan', { enabled: true }),
        f.local('PUT', '/api/lan', { enabled: false }),
        f.local('PUT', '/api/lan', { enabled: true }),
        f.local('POST', '/api/lan/pairing', { name: 'Quick' }),
        f.local('POST', '/api/lan/revoke-all', {}),
        f.local('PUT', '/api/lan', { enabled: false }),
        f.local('PUT', '/api/lan', { enabled: true }),
      ]);
      expect(steps.every((s) => s.status === 'fulfilled')).toBe(true);
      const info = await f.info();
      expect(info.enabled).toBe(true);
      expect(info.pairing).toBeNull();
      expect((f.lanServer.address() as { port: number }).port).toBe(info.port);
      expect(f.pairServer.listening).toBe(false);
    });
  });
});
