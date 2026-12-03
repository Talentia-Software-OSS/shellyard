import type WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '../../src/shared/types.js';
import { useTempHome, waitUntil } from '../helpers.js';
import { IP, Phone, startFixture, type Fixture } from './lan-fixture.js';

const kinds = (messages: ServerMessage[]): string[] => messages.map((m) => m.t);
const closed = (ws: WebSocket): Promise<void> => new Promise((r) => (ws.readyState === ws.CLOSED ? r() : ws.once('close', () => r())));
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('phone access over the WebSocket', () => {
  const home = useTempHome();
  let f: Fixture;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    f = await startFixture(home);
    expect((await f.local('PUT', '/api/lan', { enabled: true })).status).toBe(200);
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await f.close();
  });

  const open = async (phone: Phone, prove = true) => {
    const s = await phone.socket(prove);
    sockets.push(s.ws);
    return s;
  };

  const session = async (): Promise<string> => {
    const r = await f.local('POST', '/api/sessions', { profileId: 'builtin-node', name: 'work' });
    expect(r.status).toBe(201);
    return r.json().id;
  };

  it('a device hears nothing but its challenge until it signs it with its key', async () => {
    const phone = new Phone(f);
    await phone.pair();
    const quiet = await open(phone, false);
    await waitUntil(() => quiet.messages.length > 0, 2000);
    await pause(100);
    expect(kinds(quiet.messages)).toEqual(['challenge']);

    const s = await open(phone);
    await waitUntil(() => kinds(s.messages).includes('lan'), 2000);
    expect(kinds(s.messages)[0]).toBe('challenge');
    expect(kinds(s.messages)).toContain('sessions');
    // What a device is told of phone access leaves out this computer's addresses and who waits.
    const lan = s.messages.find((m) => m.t === 'lan') as Extract<ServerMessage, { t: 'lan' }>;
    expect(lan.lan.addresses).toEqual([]);
    expect(lan.lan.pending).toEqual([]);
    expect(f.lanWs.clientsOf(phone.deviceId)).toBe(1);
  });

  it('a wrong signature, or another key, closes the connection', async () => {
    const phone = new Phone(f);
    await phone.pair();
    const s = await open(phone, false);
    await waitUntil(() => s.messages.length > 0, 2000);
    s.ws.send(JSON.stringify({ t: 'proof', signature: Buffer.alloc(64).toString('base64') }));
    await closed(s.ws);

    const other = new Phone(f);
    other.id = phone.id;
    other.token = phone.token;
    const t = await open(other);
    await closed(t.ws);
    expect(kinds(t.messages)).toEqual(['challenge']);
  });

  it('its session token opens nothing over another device certificate', async () => {
    const a = new Phone(f);
    await a.pair('A');
    const b = new Phone(f);
    await b.pair('B');
    b.token = a.token;
    await expect(b.socket()).rejects.toThrow(/refused 401/);
  });

  it('typing in a terminal takes full control', async () => {
    const id = await session();
    const pty = f.ptys.at(-1)!;
    const watcher = new Phone(f);
    await watcher.pair('Watcher');
    const w = await open(watcher);
    await waitUntil(() => kinds(w.messages).includes('sessions'), 2000);
    w.ws.send(JSON.stringify({ t: 'input', id, data: 'rm -rf /\r' }));
    await pause(100);
    expect(pty.written).toEqual([]);

    const owner = new Phone(f);
    await owner.pair('Owner', { fullControl: true });
    const o = await open(owner);
    await waitUntil(() => kinds(o.messages).includes('sessions'), 2000);
    o.ws.send(JSON.stringify({ t: 'input', id, data: 'ls\r' }));
    await waitUntil(() => pty.written.includes('ls\r'), 2000);
    expect((await f.info()).log.some((e) => e.device === 'Owner' && e.action === 'Typed in "work"')).toBe(true);
  });

  it('the page on the computer keeps the size of a terminal it shows; a phone alone sets it', async () => {
    const id = await session();
    const here = await f.localSocket();
    sockets.push(here.ws);
    here.ws.send(JSON.stringify({ t: 'attach', id, cols: 160, rows: 48 }));
    await waitUntil(() => f.manager.get(id)?.cols === 160, 2000);

    const phone = new Phone(f);
    await phone.pair();
    const p = await open(phone);
    await waitUntil(() => kinds(p.messages).includes('sessions'), 2000);
    p.ws.send(JSON.stringify({ t: 'attach', id, cols: 40, rows: 30 }));
    await waitUntil(() => kinds(p.messages).includes('snapshot'), 2000);
    p.ws.send(JSON.stringify({ t: 'resize', id, cols: 42, rows: 30 }));
    await waitUntil(() => p.messages.some((m) => m.t === 'size' && m.kept === true), 2000);
    expect(f.manager.get(id)).toMatchObject({ cols: 160, rows: 48 });
    expect(p.messages.find((m) => m.t === 'size')).toEqual({ t: 'size', id, cols: 160, rows: 48, kept: true });
    // The computer's page resizing it reaches the phone, through the other listener.
    here.ws.send(JSON.stringify({ t: 'resize', id, cols: 150, rows: 40 }));
    await waitUntil(() => p.messages.some((m) => m.t === 'size' && m.cols === 150 && !m.kept), 2000);

    // Once the computer's page leaves it, the phone decides.
    here.ws.send(JSON.stringify({ t: 'detach', id }));
    await pause(50);
    p.ws.send(JSON.stringify({ t: 'resize', id, cols: 42, rows: 30 }));
    await waitUntil(() => f.manager.get(id)?.cols === 42, 2000);
  });

  it('tells the page on the computer when a device connects, and only that page', async () => {
    const here = await f.localSocket();
    sockets.push(here.ws);
    const phone = new Phone(f);
    await phone.pair('Ana');
    const p = await open(phone);
    await waitUntil(() => here.messages.some((m) => m.t === 'lanEvent'), 2000);
    const event = here.messages.find((m) => m.t === 'lanEvent') as Extract<ServerMessage, { t: 'lanEvent' }>;
    expect(event.event).toMatchObject({ kind: 'connected', deviceId: phone.deviceId, name: 'Ana' });
    expect(kinds(p.messages)).not.toContain('lanEvent');
    const status = here.messages.filter((m) => m.t === 'lan').at(-1) as Extract<ServerMessage, { t: 'lan' }>;
    expect(status.lan.clients).toBe(1);
  });

  it('"Disconnect" and "Remove" on the computer close its connections', async () => {
    const phone = new Phone(f);
    await phone.pair();
    const a = await open(phone);
    await waitUntil(() => kinds(a.messages).includes('sessions'), 2000);
    expect((await f.local('POST', `/api/lan/devices/${phone.deviceId}/disconnect`, {})).status).toBe(200);
    await closed(a.ws);
    // Disconnected, not removed: it may come back with a new session.
    expect((await phone.session()).status).toBe(200);
    const b = await open(phone);
    await waitUntil(() => kinds(b.messages).includes('sessions'), 2000);
    expect((await f.local('DELETE', `/api/lan/devices/${phone.deviceId}`)).status).toBe(200);
    await closed(b.ws);
    await expect(phone.socket()).rejects.toThrow();
  });

  it('a page whose session ran out is closed by the next check; the device signs in again', async () => {
    const phone = new Phone(f);
    await phone.pair();
    const a = await open(phone);
    await waitUntil(() => kinds(a.messages).includes('sessions'), 2000);
    await f.lan.checkNow();
    await pause(100);
    expect(a.ws.readyState).toBe(a.ws.OPEN);
    f.clock.now += 12 * 60 * 60_000 + 1;
    f.lan.noteActivity(phone.deviceId, IP);
    await f.lan.checkNow();
    await closed(a.ws);
    expect(f.lan.enabled).toBe(true);
    expect((await phone.session()).status).toBe(200);
    const b = await open(phone);
    await waitUntil(() => kinds(b.messages).includes('sessions'), 2000);
  });

  it('a page left open is not use: phone access goes off once no device has it on screen', async () => {
    const phone = new Phone(f);
    await phone.pair();
    const a = await open(phone);
    await waitUntil(() => kinds(a.messages).includes('sessions'), 2000);
    // On the device's screen, its page says so.
    f.clock.now += 29 * 60_000;
    const seenAt = f.clock.now;
    a.ws.send(JSON.stringify({ t: 'seen' }));
    for (let i = 0; (await f.info()).devices[0]?.lastSeenAt !== seenAt; i++) {
      if (i > 100) throw new Error('the page was not seen');
      await pause(20);
    }
    f.clock.now += 2 * 60_000;
    await f.lan.checkNow();
    expect(f.lan.enabled).toBe(true);
    // Then left open, off its screen.
    f.clock.now += 29 * 60_000;
    await f.lan.checkNow();
    expect((await f.info()).stoppedBecause).toBe('idle');
    await closed(a.ws);
  });

  it('switching phone access off closes every device connection', async () => {
    const phone = new Phone(f);
    await phone.pair();
    const a = await open(phone);
    await waitUntil(() => kinds(a.messages).includes('sessions'), 2000);
    expect((await f.local('PUT', '/api/lan', { enabled: false })).status).toBe(200);
    await closed(a.ws);
    expect(f.lanWs.clientCount()).toBe(0);
  });
});
