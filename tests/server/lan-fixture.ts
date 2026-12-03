import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { checkServerIdentity } from 'node:tls';
import { Agent, createServer as createHttpsServer, request as httpsRequest, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import WebSocket from 'ws';
import { ClosedStore } from '../../src/server/closed.js';
import { loadConfig } from '../../src/server/config.js';
import { createRequestHandler, type HttpDeps } from '../../src/server/http.js';
import { LanAccess, lanGate, proofMessage } from '../../src/server/lan.js';
import { LanLog } from '../../src/server/lan-log.js';
import type { LanInterface } from '../../src/server/lan-net.js';
import { createPairingHandler } from '../../src/server/lan-pairing.js';
import { LanStore } from '../../src/server/lan-store.js';
import type { LockReading } from '../../src/server/screen-lock.js';
import { SessionManager } from '../../src/server/session-manager.js';
import { StoryStore } from '../../src/server/stories.js';
import { UsageStore } from '../../src/server/usage.js';
import { attachWebSocket, Pages, type WebSocketHandle } from '../../src/server/ws.js';
import type { LanInfo, Profile, ServerMessage } from '../../src/shared/types.js';
import { fakePtyFactory, type FakePty } from '../helpers.js';

// Phone access end to end: the loopback listener (the computer's page), the mutual-TLS listener
// and the pairing listener, on 127.0.0.1, which stands in for the computer's Wi-Fi address
// (127.0.0.0/8 standing in for its subnet). A Phone plays a device: it pairs, takes its
// certificate file, and signs its challenges with a key of its own, as the page does in a browser.

export const TOKEN = 't'.repeat(64);
export const HOOK_TOKEN = 'h'.repeat(64);
export const PAGE = 'c'.repeat(32) + '.localhost';
export const IP = '127.0.0.1';
const builtin: Profile = { id: 'builtin-node', name: 'Node', kind: 'shell', command: process.execPath, args: [], cwd: '', color: '#123456', env: {}, model: null };

export interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  body: Buffer;
  json: () => any;
}

function collect(res: IncomingMessage, resolve: (r: Res) => void): void {
  const chunks: Buffer[] = [];
  res.on('data', (d: Buffer) => chunks.push(d));
  res.on('end', () => {
    const body = Buffer.concat(chunks);
    const text = body.toString('utf8');
    resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body, json: () => JSON.parse(text) });
  });
}

export interface TlsIdentity {
  pfx?: Buffer;
  passphrase?: string;
}

/** A request over TLS to the phone listeners, trusting only `ca`, with a device certificate or none. */
export function tlsCall(o: { port: number; method: string; path: string; ca: Buffer | string; id?: TlsIdentity; headers?: Record<string, string>; body?: string; agent?: Agent; host?: string }): Promise<Res> {
  const headers: Record<string, string> = { host: o.host ?? `${IP}:${o.port}`, ...(o.headers ?? {}) };
  if (o.body !== undefined) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(o.body));
  }
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host: IP, port: o.port, method: o.method, path: o.path, headers, ca: o.ca, checkServerIdentity: (_h, cert) => checkServerIdentity(IP, cert), ...(o.id ?? {}), agent: o.agent ?? false }, (res) => collect(res, resolve));
    req.on('error', reject);
    req.end(o.body);
  });
}

export function pemOf(der: Buffer): string {
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
}

export interface Fixture {
  lan: LanAccess;
  lanServer: HttpsServer;
  pairServer: HttpsServer;
  lanWs: WebSocketHandle;
  localPort: number;
  manager: SessionManager;
  ptys: FakePty[];
  clock: { now: number };
  policy: { disabled: boolean };
  locked: { value: LockReading };
  interfaces: { list: LanInterface[] };
  /** A request to the computer's own page (loopback, its token). */
  local(method: string, path: string, body?: unknown): Promise<Res>;
  info(): Promise<LanInfo>;
  /** The computer's own page's WebSocket. */
  localSocket(): Promise<{ ws: WebSocket; messages: ServerMessage[] }>;
  /** The root of the network phone access is on, as a phone trusts it. */
  ca(): string;
  close(): Promise<void>;
}

export const wifi = (network = { ip: '127.0.0.0', prefix: 8 }): LanInterface => ({ name: 'Wi-Fi', ip: IP, subnet: `${network.ip}/${network.prefix}`, network });

export async function startFixture(home: { dir: () => string }): Promise<Fixture> {
  const webDir = join(home.dir(), 'web');
  mkdirSync(webDir, { recursive: true });
  writeFileSync(join(webDir, 'index.html'), '<html>ShellYard APP</html>');
  const clock = { now: Date.now() };
  const policy = { disabled: false };
  const locked: { value: LockReading } = { value: false };
  const interfaces = { list: [wifi()] };

  const local: Server = createServer();
  await new Promise<void>((r) => local.listen(0, IP, r));
  const localPort = (local.address() as AddressInfo).port;
  const stories = new StoryStore();
  const fake = fakePtyFactory();
  const manager = new SessionManager({
    stories: () => stories.list(),
    ptyFactory: fake.factory,
    now: Date.now,
    config: () => loadConfig().config,
    port: localPort,
    hookToken: HOOK_TOKEN,
    hookScriptPath: '/h.js',
    statusScriptPath: '/s.js',
    builtins: () => [builtin],
    gitOf: async () => null,
    headOf: () => null,
  });
  const lanServer = createHttpsServer({ requestCert: true, rejectUnauthorized: true, handshakeTimeout: 2000 });
  const pairServer = createHttpsServer({ handshakeTimeout: 2000 });
  const lan = new LanAccess({
    server: lanServer,
    pairServer,
    preferredPort: () => 0,
    idleMinutes: () => 30,
    now: () => clock.now,
    interfaces: () => interfaces.list,
    policy: async () => ({ disabled: policy.disabled, source: policy.disabled ? 'test' : null }),
    screenLocked: async () => locked.value,
    store: new LanStore({ dir: home.dir, now: () => clock.now }),
    log: new LanLog({ file: null, now: () => clock.now }),
  });
  const deps: HttpDeps = {
    manager,
    stories,
    usage: new UsageStore({ now: Date.now, file: join(home.dir(), 'usage.json') }),
    closed: new ClosedStore({ now: Date.now, file: join(home.dir(), 'closed.json') }),
    lan,
    port: localPort,
    pageHost: PAGE,
    token: TOKEN,
    hookToken: HOOK_TOKEN,
    webDir,
    onShutdown: () => undefined,
  };
  local.on('request', createRequestHandler(deps));
  lanServer.on('request', createRequestHandler({ ...deps, gate: lanGate(lan) }));
  pairServer.on('request', createPairingHandler(lan, () => clock.now));
  const wsDeps = { manager, lan, port: localPort, pageHost: PAGE, token: TOKEN, pages: new Pages() };
  const localWs = attachWebSocket(local, wsDeps);
  const lanWs = attachWebSocket(lanServer, { ...wsDeps, gate: lanGate(lan), onClients: () => lan.changed() });
  lan.attachSockets(lanWs);

  const localCall = (method: string, path: string, body?: unknown): Promise<Res> => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { host: `${PAGE}:${localPort}`, 'x-shellyard-token': TOKEN, origin: `http://${PAGE}:${localPort}` };
    if (text !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(text));
    }
    return new Promise((resolve, reject) => {
      const req = request({ host: IP, port: localPort, method, path, headers }, (res) => collect(res, resolve));
      req.on('error', reject);
      req.end(text);
    });
  };

  return {
    lan,
    lanServer,
    pairServer,
    lanWs,
    localPort,
    manager,
    ptys: fake.ptys,
    clock,
    policy,
    locked,
    interfaces,
    local: localCall,
    info: async () => (await localCall('GET', '/api/lan')).json() as LanInfo,
    localSocket: () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://${IP}:${localPort}/ws`, ['shellyard', `shellyard-token.${TOKEN}`], { headers: { host: `${PAGE}:${localPort}`, origin: `http://${PAGE}:${localPort}` } });
        const messages: ServerMessage[] = [];
        ws.on('message', (d) => messages.push(JSON.parse(String(d)) as ServerMessage));
        ws.on('open', () => resolve({ ws, messages }));
        ws.on('error', reject);
      }),
    ca: () => pemOf(lan.rootDer()!),
    close: async () => {
      await lan.stop();
      localWs.close();
      lanWs.close();
      local.closeAllConnections();
      await new Promise((r) => local.close(r));
    },
  };
}

/** A device: its certificate file (once paired), and its own key, which signs its challenges. */
export class Phone {
  readonly key: KeyObject;
  readonly publicKey: string;
  id: TlsIdentity = {};
  deviceId = '';
  token = '';

  constructor(readonly f: Fixture) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.key = privateKey;
    this.publicKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  }

  port(): number {
    return this.f.lan.port();
  }

  origin(): string {
    return `https://${IP}:${this.port()}`;
  }

  sign(nonce: string): string {
    // As WebCrypto signs: r||s.
    return sign('sha256', proofMessage(nonce), { key: this.key, dsaEncoding: 'ieee-p1363' }).toString('base64');
  }

  call(method: string, path: string, o: { body?: unknown; token?: string | null; origin?: string | null; agent?: Agent; host?: string } = {}): Promise<Res> {
    const headers: Record<string, string> = {};
    const token = o.token === undefined ? this.token : o.token;
    if (token) headers['x-shellyard-token'] = token;
    const origin = o.origin === undefined ? (method === 'GET' ? null : this.origin()) : o.origin;
    if (origin) headers.origin = origin;
    return tlsCall({ port: this.port(), method, path, ca: this.f.ca(), id: this.id, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), agent: o.agent, host: o.host });
  }

  /** Pairs from "Add device" to the computer's answer: `approve` null leaves it waiting. */
  async pair(name = 'Test phone', approve: { fullControl: boolean } | null = { fullControl: false }): Promise<{ code: string }> {
    const started = await this.f.local('POST', '/api/lan/pairing', { name });
    if (started.status !== 201) throw new Error(`pairing: ${started.status} ${started.text}`);
    const pairing = (started.json() as LanInfo).pairing!;
    const url = new URL(pairing.url);
    const code = url.searchParams.get('c')!;
    const file = await tlsCall({ port: Number(url.port), method: 'GET', path: `/device.p12?c=${code}`, ca: this.f.ca() });
    if (file.status !== 200) throw new Error(`device file: ${file.status}`);
    this.id = { pfx: file.body, passphrase: pairing.password };
    this.deviceId = pairing.deviceId;
    const registered = await this.call('POST', '/api/device/register', { body: { code, publicKey: this.publicKey }, token: null });
    if (registered.status !== 200) throw new Error(`register: ${registered.status} ${registered.text}`);
    if (approve) {
      const ok = await this.f.local('POST', `/api/lan/devices/${pairing.deviceId}/approve`, approve);
      if (ok.status !== 200) throw new Error(`approve: ${ok.status} ${ok.text}`);
      await this.session();
    }
    return registered.json() as { code: string };
  }

  /** Signs a challenge for a session: its token, kept for the next calls. */
  async session(): Promise<Res> {
    const ch = await this.call('POST', '/api/device/challenge', { body: {}, token: null });
    if (ch.status !== 200) return ch;
    const r = await this.call('POST', '/api/device/session', { body: { nonce: ch.json().nonce, signature: this.sign(ch.json().nonce) }, token: null });
    if (r.status === 200) this.token = r.json().token;
    return r;
  }

  /** Opens the WebSocket as the page does; `prove` false leaves the challenge unanswered. */
  socket(prove = true): Promise<{ ws: WebSocket; messages: ServerMessage[] }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://${IP}:${this.port()}/ws`, ['shellyard', `shellyard-token.${this.token}`], {
        headers: { origin: this.origin() },
        ca: this.f.ca(),
        ...(this.id as object),
      });
      const messages: ServerMessage[] = [];
      ws.on('message', (d) => {
        const m = JSON.parse(String(d)) as ServerMessage;
        messages.push(m);
        if (m.t === 'challenge' && prove) ws.send(JSON.stringify({ t: 'proof', signature: this.sign(m.nonce) }));
      });
      ws.on('open', () => resolve({ ws, messages }));
      ws.on('unexpected-response', (_q, r) => reject(new Error(`refused ${r.statusCode}`)));
      ws.on('error', reject);
    });
  }
}
