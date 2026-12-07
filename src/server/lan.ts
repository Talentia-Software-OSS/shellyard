import { createHash, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify } from 'node:crypto';
import type { Server as HttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { join } from 'node:path';
import type { DeviceSession, LanDevice, LanEvent, LanInfo, LanLevel, LanPairing, LanPendingDevice, LanRoot, LanStatus, LanStopReason } from '../shared/types.js';
import type { Access, Gate } from './auth.js';
import { dataDir } from './config.js';
import { LanLog } from './lan-log.js';
import { inSubnet, isLanHost, lanInterfaces, remoteIPv4, type LanInterface } from './lan-net.js';
import { LanStore, type StoredAuthority, type StoredDevice } from './lan-store.js';
import { listenOnFirstFree } from './listen.js';
import { pkcs12 } from './pkcs12.js';
import { readPhoneAccessPolicy, type PhoneAccessPolicy } from './policy.js';
import { isScreenLocked, type LockReading } from './screen-lock.js';
import { certificateDer, fingerprint, issueDeviceCertificate, issueServerCertificate, type IssuedCertificate, type ServerCertificate } from './x509.js';

// Phone access: the same page, served to devices of one local network, on a listener of its own
// that exists only while the user has it switched on. Whoever gets in can reach what the page
// can, so it is held to rules of its own:
// - it listens on the one address the user picked, answers that subnet only, and refuses any
//   other sender before TLS starts;
// - TLS with a certificate of ShellYard's root for that network (x509.ts), and mutual: a device
//   gets no handshake at all without a certificate the root issued to it, during a pairing
//   approved on the computer, and not yet revoked or expired;
// - the device also holds a key it cannot export (made by its browser, see device-key.ts in the
//   page): every session and every WebSocket starts with a challenge only that key can sign, so
//   a copied certificate file opens nothing;
// - it is reached by an IPv4 address only, never by a name (DNS rebinding), and requests that
//   change something must come from its own origin;
// - what a device may ask for is an allow-list (lan-permissions.ts): watching and answering,
//   unless full control is switched on for that device on the computer;
// - it switches itself off after a while without use, when the computer locks, when the network
//   changes, and when an organization policy forbids it (policy.ts); nothing turns it back on.

/** How long the pairing page and the certificate file are available after "Add device". */
export const PAIRING_PAGE_MS = 5 * 60_000;
/** How long a pairing may take in all, approval on the computer included. */
export const PAIRING_MS = 10 * 60_000;
/** How long a device's session lasts before it signs a new challenge (the page does so by itself). */
const SESSION_MS = 12 * 60 * 60_000;
const CHALLENGE_MS = 60_000;
/**
 * Challenges and sessions a device may hold at once (one per open page is the need): past it,
 * its oldest goes. Counted per device, so one cannot push out another's.
 */
const CHALLENGES_PER_DEVICE = 16;
const SESSIONS_PER_DEVICE = 16;
/** How often the network, the lock, the idle time and the pairing are checked. */
const WATCH_MS = 15_000;
/** How often the organization's policy is read again while on. */
const POLICY_EVERY_MS = 60_000;
/** A certificate of this computer this close to its end is made again. */
const RENEW_BEFORE_MS = 24 * 60 * 60_000;

/** Takes out the oldest entries `pick` selects (a Map keeps the order of insertion) until `keep` are left. */
function keepNewest<K, V>(map: Map<K, V>, pick: (v: V) => boolean, keep: number): void {
  const picked = [...map].filter(([, v]) => pick(v));
  for (const [k] of picked.slice(0, Math.max(0, picked.length - keep))) map.delete(k);
}

/** What a device signs: the challenge, under a label of its own so the signature means nothing elsewhere. */
export function proofMessage(nonce: string): Buffer {
  return Buffer.from(`shellyard-device-v1:${nonce}`, 'utf8');
}

/** The code shown on the device and on the computer for the same key: six digits from its hash. */
export function deviceCode(publicKey: string): string {
  const n = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest().readUInt32BE(0) % 1_000_000;
  const s = String(n).padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

/** The start of a fingerprint, to compare at a glance: its first 8 bytes. */
export function fingerprintStart(fp: string): string {
  return fp.split(':').slice(0, 8).join(' ');
}

const PASSWORD_LETTERS = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

function newPassword(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += PASSWORD_LETTERS[randomInt(PASSWORD_LETTERS.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** A name the user gave a device: printable, short. */
export function deviceName(v: unknown): string {
  // eslint-disable-next-line no-control-regex
  const s = typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, 40) : '';
  return s || 'Phone';
}

/** A P-256 public key, as the page exports it (SPKI, base64); null if it is not one. */
function p256Key(publicKey: unknown): string | null {
  if (typeof publicKey !== 'string' || publicKey.length > 400) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? publicKey : null;
  } catch {
    return null;
  }
}

function signedBy(publicKey: string, nonce: string, signature: unknown): boolean {
  if (typeof signature !== 'string' || signature.length > 200) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    // WebCrypto signs ECDSA as r||s (IEEE P1363), not DER.
    return verify('sha256', proofMessage(nonce), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

function sameText(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** The fingerprint of the certificate a TLS peer presented, as x509.ts writes it. */
export function peerFingerprint(socket: unknown): string | null {
  const s = socket as Partial<TLSSocket> | null;
  if (!s || typeof s.getPeerCertificate !== 'function') return null;
  const fp = s.getPeerCertificate()?.fingerprint256;
  return typeof fp === 'string' && fp.length > 0 ? fp.toUpperCase() : null;
}

export class LanError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What phone access needs from the WebSocket attached to its listener. */
export interface LanSockets {
  clientCount(): number;
  clientsOf(deviceId: string): number;
  /** Closes every connected page, as when access is switched off. */
  disconnectAll(): void;
  disconnectDevice(deviceId: string): void;
  /** Closes each device's page that would no longer be let in (its session ran out, say). */
  recheck(): void;
}

export interface LanAccessOptions {
  /**
   * The listener of the app, made once (mutual TLS: `requestCert` and `rejectUnauthorized`), with
   * the request handler and the WebSocket attached and no certificate: it is given one, and
   * started and stopped, here.
   */
  server: HttpsServer;
  /** The listener of the pairing page, open only while a device is being paired. */
  pairServer: HttpsServer;
  /** The port tried first, read at each start (config.json). */
  preferredPort: () => number;
  idleMinutes: () => number;
  now?: () => number;
  /** Stand in for the computer's adapters, the policy and the lock, in tests. */
  interfaces?: () => LanInterface[];
  policy?: () => Promise<PhoneAccessPolicy>;
  screenLocked?: () => Promise<LockReading>;
  store?: LanStore;
  log?: LanLog;
}

interface Pairing {
  deviceId: string;
  name: string;
  code: string;
  password: string;
  authorityId: string;
  cert: IssuedCertificate;
  /** The certificate file, until it is downloaded or the pairing page closes. */
  file: Buffer | null;
  downloaded: boolean;
  pagePort: number | null;
  pageOpenUntil: number;
  expiresAt: number;
  /** Once the device has registered its key: waiting to be allowed in. */
  registered: { publicKey: string; ip: string | null } | null;
}

interface Session {
  deviceId: string;
  fingerprint: string;
  expiresAt: number;
}

/** A device a TLS connection belongs to: approved, or being paired. */
type Peer = { kind: 'device'; device: StoredDevice } | { kind: 'pairing'; pairing: Pairing };

export class LanAccess {
  private sockets: LanSockets | null = null;
  private listening = false;
  private bound: LanInterface | null = null;
  private boundPort: number | null = null;
  private root: StoredAuthority | null = null;
  private served: ServerCertificate | null = null;
  private pairing: Pairing | null = null;
  private policyState: PhoneAccessPolicy = { disabled: false, source: null };
  private policyReadAt = 0;
  private stoppedBecause: LanStopReason | null = null;
  private lastActivity = 0;
  /** Whether the log says, since phone access was switched on, that the lock cannot be read. */
  private lockUnreadableNoted = false;
  private revisionCount = 0;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private watching = false;
  private readonly sessions = new Map<string, Session>();
  private readonly challenges = new Map<string, { fingerprint: string; expiresAt: number }>();
  /**
   * Every TCP connection to the app's listener and to the pairing page's, handshakes under way
   * included: a listener closes only once its connections are gone, so they are cut, never
   * waited on.
   */
  private readonly connections = new Set<Socket>();
  private readonly pageConnections = new Set<Socket>();
  /** The TLS connections of each device certificate, to cut when it is revoked. */
  private readonly byFingerprint = new Map<string, Set<TLSSocket>>();
  private readonly listeners: Array<(s: LanStatus) => void> = [];
  private readonly eventListeners: Array<(e: LanEvent) => void> = [];
  /** Starts, stops and pairings run one after the other: a quick on-off-on must not bind twice. */
  private queue: Promise<void> = Promise.resolve();
  private storeInstance: LanStore | null;
  private logInstance: LanLog | null;

  constructor(private readonly opts: LanAccessOptions) {
    this.storeInstance = opts.store ?? null;
    this.logInstance = opts.log ?? null;
    // Before TLS: a sender outside the network is cut at once, and every connection is known.
    opts.server.prependListener('connection', (socket: Socket) => this.admit(socket, this.connections));
    opts.pairServer.prependListener('connection', (socket: Socket) => this.admit(socket, this.pageConnections));
    opts.server.on('secureConnection', (socket: TLSSocket) => this.secured(socket));
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private store(): LanStore {
    this.storeInstance ??= new LanStore({ now: () => this.now() });
    return this.storeInstance;
  }

  private log(): LanLog {
    this.logInstance ??= new LanLog({ file: join(dataDir(), 'lan-log.jsonl'), now: () => this.now() });
    return this.logInstance;
  }

  private interfaces(): LanInterface[] {
    return (this.opts.interfaces ?? lanInterfaces)();
  }

  attachSockets(sockets: LanSockets): void {
    this.sockets = sockets;
  }

  get enabled(): boolean {
    return this.listening;
  }

  /** The port it listens on; while off, the one it will try first. */
  port(): number {
    return this.boundPort ?? this.opts.preferredPort();
  }

  /** The address it listens on, while on. */
  address(): LanInterface | null {
    return this.bound;
  }

  // --- Connections ------------------------------------------------------------------------

  /** Whether a sender may connect: phone access is on, and the sender is on its network. */
  remoteAllowed(address: string | undefined): boolean {
    const ip = remoteIPv4(address);
    return this.listening && this.bound !== null && ip !== null && inSubnet(ip, this.bound.network);
  }

  private admit(socket: Socket, tracked: Set<Socket>): void {
    if (!this.remoteAllowed(socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    tracked.add(socket);
    socket.once('close', () => tracked.delete(socket));
  }

  private secured(socket: TLSSocket): void {
    const fp = peerFingerprint(socket);
    // The handshake checked that the root issued it; whether it is still allowed is checked here.
    if (fp === null || this.peer(fp) === null) {
      socket.destroy();
      return;
    }
    let set = this.byFingerprint.get(fp);
    if (!set) this.byFingerprint.set(fp, (set = new Set()));
    set.add(socket);
    socket.once('close', () => {
      set.delete(socket);
      if (set.size === 0 && this.byFingerprint.get(fp) === set) this.byFingerprint.delete(fp);
    });
  }

  private cut(fp: string): void {
    for (const s of this.byFingerprint.get(fp) ?? []) s.destroy();
    this.byFingerprint.delete(fp);
    for (const [token, session] of this.sessions) if (session.fingerprint === fp) this.sessions.delete(token);
  }

  /** An approved device that may connect now: on this network's root, its certificate current. */
  private activeDevice(d: StoredDevice | null): StoredDevice | null {
    if (!d || !this.root || d.authorityId !== this.root.id || d.expiresAt <= this.now()) return null;
    return d;
  }

  private peer(fp: string): Peer | null {
    const device = this.activeDevice(this.store().devices().find((d) => d.fingerprint === fp) ?? null);
    if (device) return { kind: 'device', device };
    const p = this.pairing;
    if (p && p.cert.fingerprint === fp && p.expiresAt > this.now()) return { kind: 'pairing', pairing: p };
    return null;
  }

  /** The device of a request's connection; null if there is none (or it is no longer allowed). */
  peerOf(socket: unknown): Peer | null {
    const fp = peerFingerprint(socket);
    return fp === null ? null : this.peer(fp);
  }

  // --- On and off ---------------------------------------------------------------------------

  private async readPolicy(force = false): Promise<PhoneAccessPolicy> {
    if (force || this.now() - this.policyReadAt >= POLICY_EVERY_MS) {
      this.policyState = await (this.opts.policy ?? readPhoneAccessPolicy)();
      this.policyReadAt = this.now();
    }
    return this.policyState;
  }

  /** Reads the organization's policy (at most once a minute), for the status shown before phone access is switched on. */
  async refreshPolicy(): Promise<void> {
    const before = this.policyState.disabled;
    await this.readPolicy();
    if (before !== this.policyState.disabled) this.emit();
  }

  /** Switches phone access on, on the address `ip` (or the likeliest one). */
  start(ip?: string): Promise<void> {
    return this.serialize(async () => {
      if (this.listening && (!ip || ip === this.bound?.ip)) return;
      if (this.listening) await this.halt(null, 'moved to another network');
      const policy = await this.readPolicy(true);
      if (policy.disabled) {
        this.emit();
        throw new LanError(403, 'Phone access is disabled by your organization.');
      }
      const all = this.interfaces();
      const iface = ip ? all.find((a) => a.ip === ip) : all[0];
      if (!iface) throw new LanError(409, ip ? `${ip} is not an address phone access can use.` : 'This computer has no address on a local network.');
      const root = this.store().authorityFor(iface.network);
      const served = issueServerCertificate(root, [iface.ip], new Date(this.now()));
      this.opts.server.setSecureContext({ key: served.key, cert: served.cert, ca: root.cert });
      this.opts.pairServer.setSecureContext({ key: served.key, cert: served.cert });
      this.root = root;
      this.served = served;
      this.bound = iface;
      // Listening first: a sender is let in only once it is known to be on.
      this.listening = true;
      try {
        this.boundPort = await listenOnFirstFree(this.opts.server, this.opts.preferredPort(), iface.ip);
      } catch (e) {
        this.listening = false;
        this.bound = null;
        throw e;
      }
      this.stoppedBecause = null;
      this.lockUnreadableNoted = false;
      this.lastActivity = this.now();
      this.watchTimer = setInterval(() => void this.watch(), WATCH_MS);
      this.watchTimer.unref?.();
      this.record(null, null, `Switched on, on ${iface.name} (${iface.ip})`);
      this.emit();
    });
  }

  /** Switches phone access off; `reason` when it does so by itself. */
  stop(reason: LanStopReason | null = null): Promise<void> {
    return this.serialize(() => this.halt(reason));
  }

  private async halt(reason: LanStopReason | null, note?: string): Promise<void> {
    if (!this.listening) return;
    this.listening = false;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    // The devices are cut first, all at once: nothing below waits before they are.
    this.sessions.clear();
    this.challenges.clear();
    this.sockets?.disconnectAll();
    const { server } = this.opts;
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections();
    // Connections still in their handshake are not the server's yet: they are cut here, so
    // that switching off never waits on them.
    for (const s of this.connections) s.destroy();
    this.connections.clear();
    this.byFingerprint.clear();
    await Promise.all([closed, this.closePairingPage()]);
    this.pairing = null;
    this.bound = null;
    this.boundPort = null;
    this.served = null;
    this.stoppedBecause = reason;
    const why: Record<LanStopReason, string> = {
      idle: `Switched off: nothing done from a device for ${this.opts.idleMinutes()} minutes`,
      locked: 'Switched off: this computer was locked',
      network: 'Switched off: the network changed',
      policy: 'Switched off: disabled by your organization',
    };
    this.record(null, null, note ? `Switched off: ${note}` : reason ? why[reason] : 'Switched off');
    this.emit();
  }

  /** The checks made while on: each may switch phone access off. */
  private async watch(): Promise<void> {
    if (!this.listening || this.watching) return;
    this.watching = true;
    try {
      const now = this.now();
      // Checked again in the queue: by then "Add device" may have started another pairing.
      await this.serialize(async () => {
        const p = this.pairing;
        if (p && p.expiresAt <= this.now()) await this.dropPairing('The pairing expired');
        else if (p && p.pagePort !== null && p.pageOpenUntil <= this.now()) await this.closePairingPage();
      });
      if (!this.listening) return;
      // A page whose session ran out, or whose device was removed or expired, is closed.
      this.sockets?.recheck();
      const bound = this.bound;
      if (bound && !this.interfaces().some((a) => a.ip === bound.ip && a.subnet === bound.subnet)) return void (await this.stop('network'));
      // A page left open is not use: a device's page says so while it is on its screen ("seen"),
      // and the idle time counts from when none is.
      if (now - this.lastActivity >= this.opts.idleMinutes() * 60_000) return void (await this.stop('idle'));
      const lock = await (this.opts.screenLocked ?? isScreenLocked)();
      if (lock === true) return void (await this.stop('locked'));
      if (lock === 'unavailable' && !this.lockUnreadableNoted) {
        this.lockUnreadableNoted = true;
        this.record(null, null, 'The screen lock cannot be read on this computer: locking it will not switch phone access off');
        this.emit();
      }
      if ((await this.readPolicy()).disabled) return void (await this.stop('policy'));
      if (this.served && this.root && this.served.notAfter.getTime() - now < RENEW_BEFORE_MS) {
        this.served = issueServerCertificate(this.root, this.served.ips, new Date(now));
        this.opts.server.setSecureContext({ key: this.served.key, cert: this.served.cert, ca: this.root.cert });
        this.opts.pairServer.setSecureContext({ key: this.served.key, cert: this.served.cert });
      }
    } finally {
      this.watching = false;
    }
  }

  /** Runs the checks now (tests). */
  checkNow(): Promise<void> {
    return this.watch();
  }

  /** Something was done from a device: the idle time starts again. */
  noteActivity(deviceId: string | null, ip: string | null): void {
    this.lastActivity = this.now();
    if (deviceId) this.store().touchDevice(deviceId, ip);
  }

  // --- Pairing ------------------------------------------------------------------------------

  /** Starts pairing a new device: its certificate, its file, and the page it opens first. */
  startPairing(name: unknown): Promise<LanPairing> {
    return this.serialize(async () => {
      if (!this.listening || !this.root || !this.bound || this.boundPort === null) throw new LanError(409, 'Switch phone access on first.');
      if (this.pairing) await this.dropPairing('Pairing started again');
      const now = this.now();
      const deviceId = randomBytes(8).toString('hex');
      const label = deviceName(name);
      const cert = issueDeviceCertificate(this.root, deviceId, label, new Date(now));
      const password = newPassword();
      const pairing: Pairing = {
        deviceId,
        name: label,
        code: randomBytes(16).toString('hex'),
        password,
        authorityId: this.root.id,
        cert,
        file: pkcs12({ certPem: cert.cert, keyPem: cert.key, password, friendlyName: `ShellYard: ${label}` }),
        downloaded: false,
        pagePort: null,
        pageOpenUntil: now + PAIRING_PAGE_MS,
        expiresAt: now + PAIRING_MS,
        registered: null,
      };
      pairing.pagePort = await listenOnFirstFree(this.opts.pairServer, this.boundPort + 1, this.bound.ip);
      this.pairing = pairing;
      this.lastActivity = now;
      this.record(null, null, `Pairing started for "${label}"`);
      this.emit();
      return this.pairingInfo()!;
    });
  }

  cancelPairing(): Promise<void> {
    return this.serialize(() => this.dropPairing('Pairing cancelled'));
  }

  private async dropPairing(note: string): Promise<void> {
    const p = this.pairing;
    if (!p) return;
    await this.closePairingPage();
    this.pairing = null;
    this.cut(p.cert.fingerprint);
    this.record(p.name, p.registered?.ip ?? null, note);
    this.emit();
  }

  private async closePairingPage(): Promise<void> {
    const p = this.pairing;
    if (!p || p.pagePort === null) return;
    p.pagePort = null;
    p.file = null;
    const server = this.opts.pairServer;
    if (!server.listening) return;
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections();
    // As in halt: a connection held open in its handshake must not hold the page open.
    for (const s of this.pageConnections) s.destroy();
    this.pageConnections.clear();
    await closed;
  }

  private pairingInfo(): LanPairing | null {
    const p = this.pairing;
    if (!p || !this.bound) return null;
    return {
      deviceId: p.deviceId,
      name: p.name,
      url: p.pagePort === null ? '' : `https://${this.bound.ip}:${p.pagePort}/pair?c=${p.code}`,
      password: p.password,
      downloaded: p.downloaded,
      expiresAt: p.expiresAt,
    };
  }

  /** The pairing a code from the pairing page names, while its page is open. */
  pairingFor(code: unknown, port: number): { name: string; appUrl: string; root: LanRoot; expiresAt: number; downloaded: boolean } | null {
    const p = this.pairing;
    if (!p || typeof code !== 'string' || !sameText(code, p.code) || p.pagePort !== port || p.pageOpenUntil <= this.now()) return null;
    if (!this.bound || this.boundPort === null) return null;
    return { name: p.name, appUrl: `https://${this.bound.ip}:${this.boundPort}/#pair=${p.code}`, root: this.rootInfo()!, expiresAt: p.pageOpenUntil, downloaded: p.downloaded };
  }

  /** The device's certificate file, handed out once. */
  takeDeviceFile(code: unknown, port: number): { name: string; file: Buffer } | null {
    if (!this.pairingFor(code, port)) return null;
    const p = this.pairing!;
    const file = p.file;
    if (!file) return null;
    p.file = null;
    p.downloaded = true;
    this.record(p.name, null, 'Took its certificate file');
    this.emit();
    return { name: p.name, file };
  }

  /** The root of the network, as a phone installs it. */
  rootDer(): Buffer | null {
    return this.root ? certificateDer(this.root.cert) : null;
  }

  private rootInfo(): LanRoot | null {
    if (!this.root) return null;
    const fp = fingerprint(this.root.cert);
    return { name: this.root.name, fingerprint: fp, fingerprintStart: fingerprintStart(fp) };
  }

  /**
   * The device being paired names its key, over its new certificate: it now waits to be allowed
   * in on the computer. Returns the code both show.
   */
  register(socket: unknown, code: unknown, publicKey: unknown, ip: string | null): { code: string } {
    const p = this.pairing;
    const fp = peerFingerprint(socket);
    if (!p || fp !== p.cert.fingerprint || typeof code !== 'string' || !sameText(code, p.code) || p.expiresAt <= this.now()) {
      throw new LanError(403, 'This pairing has expired. Add the device again on the computer.');
    }
    if (p.registered) throw new LanError(409, 'This device is already waiting to be allowed in.');
    const key = p256Key(publicKey);
    if (!key) throw new LanError(400, 'The device key must be a P-256 public key (SPKI, base64).');
    p.registered = { publicKey: key, ip };
    this.lastActivity = this.now();
    void this.serialize(() => this.closePairingPage());
    this.record(p.name, ip, 'Paired, waiting to be allowed in');
    this.emit();
    return { code: deviceCode(key) };
  }

  approve(deviceId: string, fullControl: boolean): Promise<void> {
    return this.serialize(async () => {
      const p = this.pairing;
      if (!p || p.deviceId !== deviceId || !p.registered || p.expiresAt <= this.now()) throw new LanError(404, 'No such device is waiting.');
      this.store().putDevice({
        id: p.deviceId,
        name: p.name,
        authorityId: p.authorityId,
        fingerprint: p.cert.fingerprint,
        publicKey: p.registered.publicKey,
        fullControl,
        createdAt: this.now(),
        expiresAt: p.cert.notAfter.getTime(),
        lastSeenAt: null,
        lastIp: p.registered.ip,
      });
      this.pairing = null;
      this.record(p.name, p.registered.ip, fullControl ? 'Allowed in, with full control' : 'Allowed in, to watch and answer');
      this.emit();
    });
  }

  deny(deviceId: string): Promise<void> {
    return this.serialize(async () => {
      const p = this.pairing;
      if (!p || p.deviceId !== deviceId) throw new LanError(404, 'No such device is waiting.');
      await this.dropPairing('Refused on the computer');
    });
  }

  setFullControl(deviceId: string, fullControl: boolean): void {
    const d = this.store().device(deviceId);
    if (!d) throw new LanError(404, 'No such device.');
    if (d.fullControl === fullControl) return;
    this.store().putDevice({ ...d, fullControl });
    // Its pages get in again, with the new level.
    this.disconnect(deviceId);
    this.record(d.name, null, fullControl ? 'Full control switched on' : 'Full control switched off');
    this.emit();
  }

  /** Closes a device's connections now; it may connect again. */
  disconnect(deviceId: string): void {
    const d = this.store().device(deviceId);
    if (!d) throw new LanError(404, 'No such device.');
    this.sockets?.disconnectDevice(deviceId);
    this.cut(d.fingerprint);
  }

  /** Removes a device: its certificate opens nothing from now on. */
  revoke(deviceId: string): void {
    const d = this.store().device(deviceId);
    if (!d || !this.store().removeDevice(deviceId)) throw new LanError(404, 'No such device.');
    this.sockets?.disconnectDevice(deviceId);
    this.cut(d.fingerprint);
    this.record(d.name, null, 'Removed');
    this.emit();
  }

  revokeAll(): Promise<void> {
    return this.serialize(async () => {
      await this.dropPairing('Pairing cancelled');
      const removed = this.store().removeAllDevices();
      for (const d of removed) {
        this.sockets?.disconnectDevice(d.id);
        this.cut(d.fingerprint);
      }
      this.record(null, null, `Removed every device (${removed.length})`);
      this.emit();
    });
  }

  // --- Sessions -----------------------------------------------------------------------------

  /** A challenge for the device of this connection to sign; null if it is no device. */
  challenge(socket: unknown): string | null {
    const fp = peerFingerprint(socket);
    if (fp === null || this.peer(fp) === null) return null;
    const now = this.now();
    for (const [n, c] of this.challenges) if (c.expiresAt <= now) this.challenges.delete(n);
    keepNewest(this.challenges, (c) => c.fingerprint === fp, CHALLENGES_PER_DEVICE - 1);
    const nonce = randomBytes(32).toString('base64url');
    this.challenges.set(nonce, { fingerprint: fp, expiresAt: now + CHALLENGE_MS });
    return nonce;
  }

  /** Whether `signature` signs `nonce`, issued to this connection's device, with the device's own key. */
  private proven(socket: unknown, nonce: unknown, signature: unknown): Peer | null {
    const fp = peerFingerprint(socket);
    if (fp === null || typeof nonce !== 'string') return null;
    const c = this.challenges.get(nonce);
    this.challenges.delete(nonce);
    if (!c || c.fingerprint !== fp || c.expiresAt <= this.now()) return null;
    const peer = this.peer(fp);
    if (!peer) return null;
    const key = peer.kind === 'device' ? peer.device.publicKey : peer.pairing.registered?.publicKey;
    return key && signedBy(key, nonce, signature) ? peer : null;
  }

  /**
   * A session for a device that signed its challenge: the token its page sends with each
   * request. "pending" while it waits to be allowed in on the computer.
   */
  openSession(socket: unknown, nonce: unknown, signature: unknown): DeviceSession | 'pending' {
    const peer = this.proven(socket, nonce, signature);
    if (!peer) throw new LanError(403, 'This device is not paired with ShellYard, or no longer.');
    if (peer.kind === 'pairing') return 'pending';
    const d = peer.device;
    const now = this.now();
    for (const [t, s] of this.sessions) if (s.expiresAt <= now) this.sessions.delete(t);
    keepNewest(this.sessions, (s) => s.fingerprint === d.fingerprint, SESSIONS_PER_DEVICE - 1);
    const token = randomBytes(32).toString('hex');
    this.sessions.set(token, { deviceId: d.id, fingerprint: d.fingerprint, expiresAt: now + SESSION_MS });
    return { token, level: d.fullControl ? 'full' : 'answer', name: d.name };
  }

  /** A WebSocket's answer to its challenge. */
  verifyProof(socket: unknown, nonce: string, signature: unknown): boolean {
    return this.proven(socket, nonce, signature)?.kind === 'device';
  }

  /** What a request with this token, on this connection, may do; null if nothing. */
  authorize(socket: unknown, token: string | null): Access | null {
    if (!this.listening || !token) return null;
    const session = this.sessions.get(token);
    const fp = peerFingerprint(socket);
    if (!session || fp === null || session.fingerprint !== fp) return null;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(token);
      return null;
    }
    const peer = this.peer(fp);
    if (peer?.kind !== 'device' || peer.device.id !== session.deviceId) return null;
    const level: LanLevel = peer.device.fullControl ? 'full' : 'answer';
    const ip = remoteIPv4((socket as Socket).remoteAddress);
    return { level, deviceId: peer.device.id, device: peer.device.name, ip };
  }

  /** A device's page connected (its WebSocket proved its key): the computer is told. */
  connected(access: Access): void {
    if (access.level === 'local') return;
    this.record(access.device, access.ip, 'Connected');
    const e: LanEvent = { kind: 'connected', deviceId: access.deviceId, name: access.device, ip: access.ip, at: this.now() };
    for (const cb of this.eventListeners) cb(e);
    this.emit();
  }

  /** Writes what a device did (or what was done on the computer) to the log. */
  record(device: string | null, ip: string | null, action: string): void {
    this.log().add({ device, ip, action });
  }

  // --- Status -------------------------------------------------------------------------------

  status(): LanStatus {
    const p = this.pairing;
    const pending: LanPendingDevice[] = p?.registered ? [{ id: p.deviceId, name: p.name, ip: p.registered.ip, code: deviceCode(p.registered.publicKey) }] : [];
    return {
      enabled: this.listening,
      address: this.bound ? { name: this.bound.name, ip: this.bound.ip, subnet: this.bound.subnet } : null,
      port: this.port(),
      addresses: this.interfaces().map(({ name, ip, subnet }) => ({ name, ip, subnet })),
      clients: this.listening ? (this.sockets?.clientCount() ?? 0) : 0,
      disabledByPolicy: this.policyState.disabled,
      stoppedBecause: this.stoppedBecause,
      pending,
      revision: this.revisionCount,
    };
  }

  /** Everything the dialog on the computer shows. */
  info(): LanInfo {
    const devices: LanDevice[] = this.store()
      .devices()
      .map((d) => ({
        id: d.id,
        name: d.name,
        fullControl: d.fullControl,
        network: this.store().authority(d.authorityId)?.subnet ?? '',
        createdAt: d.createdAt,
        expiresAt: d.expiresAt,
        lastSeenAt: d.lastSeenAt,
        lastIp: d.lastIp,
        connections: this.sockets?.clientsOf(d.id) ?? 0,
      }));
    return { ...this.status(), devices, pairing: this.pairingInfo(), root: this.rootInfo(), idleMinutes: this.opts.idleMinutes(), log: this.log().recent(100) };
  }

  onChange(cb: (s: LanStatus) => void): void {
    this.listeners.push(cb);
  }

  onEvent(cb: (e: LanEvent) => void): void {
    this.eventListeners.push(cb);
  }

  /** Something the status shows has changed (a device connected or left). */
  changed(): void {
    this.emit();
  }

  private emit(): void {
    this.revisionCount++;
    const s = this.status();
    for (const cb of this.listeners) cb(s);
  }

  private serialize<T>(step: () => Promise<T>): Promise<T> {
    const next = this.queue.then(step);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

/** The gate of the phone listener (see the top of this file). */
export function lanGate(lan: Pick<LanAccess, 'enabled' | 'port' | 'remoteAllowed' | 'authorize' | 'challenge' | 'verifyProof'>): Gate {
  return {
    local: false,
    classify: (req) => (lan.enabled && lan.remoteAllowed(req.socket.remoteAddress) && isLanHost(req.headers.host, lan.port()) ? 'page' : 'foreign'),
    authorize: (req, token) => lan.authorize(req.socket, token),
    originAllowed: (origin, req) => {
      const host = req.headers.host;
      return origin !== undefined && isLanHost(host, lan.port()) && origin.toLowerCase() === `https://${host}`;
    },
    wsOrigin: (req) => `wss://${req.headers.host ?? ''}`,
    challenge: (req) => lan.challenge(req.socket),
    verifyProof: (req, nonce, signature) => lan.verifyProof(req.socket, nonce, signature),
  };
}
