import type { DeviceSession } from '../shared/types.js';

// A paired device's own key, as the page on a phone holds it. The certificate the phone
// installed opens the connection; this key, made here and never readable (not even by this
// page), is what proves on each session and each WebSocket that this is the browser that was
// allowed in: a copy of the certificate file opens nothing without it.

/** What a device signs: the same text the server checks (lan.ts, proofMessage). */
export const PROOF_PREFIX = 'shellyard-device-v1:';

export interface DeviceKey {
  /** Made non-extractable: it can sign, and nothing can read it out. */
  privateKey: CryptoKey;
  /** The public key, SPKI, base64: what the computer is given when the device registers. */
  publicKey: string;
}

/** The pairing code in the address the pairing page opens (#pair=…), as the server makes it. */
export function takePairCode(hash: string): string | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const code = params.get('pair');
  return code && /^[0-9a-f]{32}$/.test(code) ? code : null;
}

export function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text);
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}

export async function newDeviceKey(subtle: SubtleCrypto = crypto.subtle): Promise<DeviceKey> {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { privateKey: pair.privateKey, publicKey: toBase64(await subtle.exportKey('spki', pair.publicKey)) };
}

/** The signature of a challenge, as the server checks it: ECDSA P-256, SHA-256, r||s, base64. */
export async function signNonce(key: CryptoKey, nonce: string, subtle: SubtleCrypto = crypto.subtle): Promise<string> {
  return toBase64(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(PROOF_PREFIX + nonce)));
}

/**
 * The code shown on the device while it waits, worked out from its own key: the computer shows
 * the code of the key it was given. The same code on both means the computer is allowing this
 * device in, and no other.
 */
export async function deviceCodeOf(publicKey: string, subtle: SubtleCrypto = crypto.subtle): Promise<string> {
  const digest = new DataView(await subtle.digest('SHA-256', fromBase64(publicKey)));
  const s = String(digest.getUint32(0) % 1_000_000).padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

const DB_NAME = 'shellyard-device';
const DB_STORE = 'keys';
const DB_KEY = 'device';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** The key kept by this browser for this address (IndexedDB keeps a CryptoKey as it is, unreadable). */
export async function loadDeviceKey(): Promise<DeviceKey | null> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const req = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get(DB_KEY);
      req.onsuccess = () => resolve((req.result as DeviceKey | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function saveDeviceKey(key: DeviceKey): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(key, DB_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Where the page on a phone is, before it shows ShellYard. */
export type PhoneStage =
  | { stage: 'starting' }
  /** Paired; the computer has not answered yet. `code` is the one to compare with the computer's. */
  | { stage: 'waiting'; code: string }
  | { stage: 'in'; session: DeviceSession }
  /** `pairing-over`: the pairing link was used or ran out; `not-paired`: no device of this page is allowed in. */
  | { stage: 'refused'; why: 'not-paired' | 'pairing-over' }
  /** The computer does not answer: phone access off, or this device refused or removed. */
  | { stage: 'unreachable' };

export interface DeviceReply {
  status: number;
  json(): Promise<unknown>;
}

export interface DeviceDeps {
  /** A POST to the computer, without the session token; throws when the computer is not reached. */
  post(path: string, body: unknown): Promise<DeviceReply>;
  load(): Promise<DeviceKey | null>;
  save(key: DeviceKey): Promise<void>;
  newKey(): Promise<DeviceKey>;
  sign(key: DeviceKey, nonce: string): Promise<string>;
  code(publicKey: string): Promise<string>;
  sleep(ms: number): Promise<void>;
  onStage(stage: PhoneStage): void;
}

/** How often a waiting device asks whether it has been allowed in. */
export const WAIT_MS = 2000;
const RETRY_MS = [1000, 2000, 4000, 8000];

async function reach(deps: DeviceDeps, path: string, body: unknown): Promise<DeviceReply> {
  for (let i = 0; ; i++) {
    try {
      return await deps.post(path, body);
    } catch {
      deps.onStage({ stage: 'unreachable' });
      await deps.sleep(RETRY_MS[Math.min(i, RETRY_MS.length - 1)]!);
    }
  }
}

/**
 * A session for this device: it registers its key first when the page was opened with a pairing
 * code, waits for the computer to allow it in, then signs a challenge. Null when it is not let in.
 */
export async function deviceSession(deps: DeviceDeps, pairCode: string | null): Promise<DeviceSession | null> {
  let key = await deps.load();
  if (pairCode) {
    const fresh = await deps.newKey();
    const r = await reach(deps, '/api/device/register', { code: pairCode, publicKey: fresh.publicKey });
    if (r.status === 200) {
      await deps.save(fresh);
      key = fresh;
    } else if (r.status === 409) {
      // Registered already, from another tab of this page: its key is the one kept.
      key = await deps.load();
    } else {
      deps.onStage({ stage: 'refused', why: 'pairing-over' });
      return null;
    }
  }
  if (!key) {
    deps.onStage({ stage: 'refused', why: 'not-paired' });
    return null;
  }
  const code = await deps.code(key.publicKey);
  for (;;) {
    const ch = await reach(deps, '/api/device/challenge', {});
    if (ch.status !== 200) break;
    const { nonce } = (await ch.json()) as { nonce: string };
    const s = await reach(deps, '/api/device/session', { nonce, signature: await deps.sign(key, nonce) });
    if (s.status === 200) {
      const session = (await s.json()) as DeviceSession;
      deps.onStage({ stage: 'in', session });
      return session;
    }
    if (s.status !== 202) break;
    deps.onStage({ stage: 'waiting', code });
    await deps.sleep(WAIT_MS);
  }
  deps.onStage({ stage: 'refused', why: 'not-paired' });
  return null;
}

/** The browser's own: fetch, IndexedDB, WebCrypto. */
export function browserDeviceDeps(onStage: (stage: PhoneStage) => void): DeviceDeps {
  return {
    post: async (path, body) => {
      const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, json: () => res.json() };
    },
    load: loadDeviceKey,
    save: saveDeviceKey,
    newKey: () => newDeviceKey(),
    sign: (key, nonce) => signNonce(key.privateKey, nonce),
    code: (publicKey) => deviceCodeOf(publicKey),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    onStage,
  };
}
