import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './config.js';
import { parseSubnet, subnetText } from './lan-net.js';
import { createAuthority, type Authority, type Subnet } from './x509.js';

// What phone access keeps on disk, readable by the user only:
// - lan-ca.json: a root per network (subnet) phone access was used on, with its key;
// - lan-devices.json: the devices paired and approved, each with its certificate's fingerprint
//   and the public key of the key it holds (device-key.ts in the page).
// A device being paired lives in memory only, until it is approved.

export interface StoredAuthority extends Authority {
  id: string;
  /** The subnet it vouches for, as "192.168.1.0/24". */
  subnet: string;
  createdAt: number;
}

export interface StoredDevice {
  id: string;
  name: string;
  /** The root its certificate is from: the network it was paired on. */
  authorityId: string;
  /** SHA-256 of its certificate, as the TLS peer shows it. */
  fingerprint: string;
  /** The public key (SPKI, base64) of the device's own key, which signs each connection. */
  publicKey: string;
  /** Allowed everything the page on this computer may do, not only watching and answering. */
  fullControl: boolean;
  createdAt: number;
  /** When its certificate ends: it is then paired again. */
  expiresAt: number;
  lastSeenAt: number | null;
  lastIp: string | null;
}

/** Roots kept: the networks used most recently. */
const MAX_AUTHORITIES = 8;

function writePrivate(path: string, value: unknown): void {
  // Holds keys: readable by the user only, from the moment it exists.
  rmSync(path, { force: true });
  writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Not supported on every file system; the home folder's own permissions still apply.
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function validAuthority(a: Partial<StoredAuthority> | null | undefined, now: number): a is StoredAuthority {
  if (!a || typeof a.id !== 'string' || typeof a.subnet !== 'string' || typeof a.name !== 'string' || typeof a.cert !== 'string' || typeof a.key !== 'string') return false;
  if (parseSubnet(a.subnet) === null) return false;
  try {
    const x = new X509Certificate(a.cert);
    return x.ca && x.checkPrivateKey(createPrivateKey(a.key)) && new Date(x.validTo).getTime() > now;
  } catch {
    return false;
  }
}

function validDevice(d: Partial<StoredDevice> | null | undefined): d is StoredDevice {
  return (
    !!d &&
    typeof d.id === 'string' &&
    typeof d.name === 'string' &&
    typeof d.authorityId === 'string' &&
    typeof d.fingerprint === 'string' &&
    typeof d.publicKey === 'string' &&
    typeof d.fullControl === 'boolean' &&
    typeof d.createdAt === 'number' &&
    typeof d.expiresAt === 'number'
  );
}

export class LanStore {
  private roots: StoredAuthority[];
  private paired: StoredDevice[];

  constructor(private readonly o: { dir?: () => string; now: () => number }) {
    this.forgetEarlierFiles();
    const now = o.now();
    const ca = readJson(this.path('lan-ca.json')) as { version?: unknown; authorities?: unknown } | null;
    this.roots = Array.isArray(ca?.authorities) ? (ca.authorities as Array<Partial<StoredAuthority>>).filter((a): a is StoredAuthority => validAuthority(a, now)) : [];
    const devices = readJson(this.path('lan-devices.json')) as { devices?: unknown } | null;
    this.paired = Array.isArray(devices?.devices) ? (devices.devices as Array<Partial<StoredDevice>>).filter(validDevice) : [];
    this.paired = this.paired.filter((d) => this.roots.some((r) => r.id === d.authorityId));
  }

  private path(name: string): string {
    return join((this.o.dir ?? dataDir)(), name);
  }

  /**
   * Phone access up to 0.2.9 kept a bearer token (lan.json) and one root for every private range
   * (lan-ca.json without a version). Both are removed: the token no longer opens anything, and
   * without its key the old root, still trusted by the phones that installed it, signs nothing.
   */
  private forgetEarlierFiles(): void {
    rmSync(this.path('lan.json'), { force: true });
    const ca = readJson(this.path('lan-ca.json')) as { version?: unknown } | null;
    if (ca !== null && ca.version !== 2) rmSync(this.path('lan-ca.json'), { force: true });
  }

  /** The root of a network, made (and kept) the first time it is needed there. */
  authorityFor(network: Subnet): StoredAuthority {
    const subnet = subnetText(network);
    const found = this.roots.find((r) => r.subnet === subnet);
    if (found) {
      // The most recently used last: the oldest is the one dropped.
      this.roots = [...this.roots.filter((r) => r !== found), found];
      this.saveAuthorities();
      return found;
    }
    const id = randomBytes(4).toString('hex');
    const name = `ShellYard ${subnet} ${id}`;
    const made: StoredAuthority = { ...createAuthority(name, [network], new Date(this.o.now())), id, subnet, createdAt: this.o.now() };
    this.roots.push(made);
    while (this.roots.length > MAX_AUTHORITIES) {
      const dropped = this.roots.shift()!;
      this.paired = this.paired.filter((d) => d.authorityId !== dropped.id);
    }
    this.saveAuthorities();
    this.saveDevices();
    return made;
  }

  authority(id: string): StoredAuthority | null {
    return this.roots.find((r) => r.id === id) ?? null;
  }

  devices(): StoredDevice[] {
    return [...this.paired];
  }

  device(id: string): StoredDevice | null {
    return this.paired.find((d) => d.id === id) ?? null;
  }

  putDevice(d: StoredDevice): void {
    this.paired = [...this.paired.filter((x) => x.id !== d.id), d];
    this.saveDevices();
  }

  /** Notes when a device was last seen, written at most once a minute per device. */
  touchDevice(id: string, ip: string | null): void {
    const d = this.device(id);
    if (!d) return;
    const now = this.o.now();
    const stale = d.lastSeenAt === null || now - d.lastSeenAt > 60_000 || d.lastIp !== ip;
    d.lastSeenAt = now;
    d.lastIp = ip;
    if (stale) this.saveDevices();
  }

  removeDevice(id: string): boolean {
    const before = this.paired.length;
    this.paired = this.paired.filter((d) => d.id !== id);
    if (this.paired.length === before) return false;
    this.saveDevices();
    return true;
  }

  removeAllDevices(): StoredDevice[] {
    const removed = this.paired;
    this.paired = [];
    this.saveDevices();
    return removed;
  }

  private saveAuthorities(): void {
    writePrivate(this.path('lan-ca.json'), { version: 2, authorities: this.roots });
  }

  private saveDevices(): void {
    writePrivate(this.path('lan-devices.json'), { devices: this.paired });
  }
}
