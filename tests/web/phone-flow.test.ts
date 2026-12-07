import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceDeps, DeviceKey } from '../../src/web/device.js';

// The page on a phone, driven with a fake page (address, storage, history, WebSocket, fetch)
// and a fake computer answering the device endpoints. The device key is a stand-in: the real
// one needs IndexedDB, and device.test.ts checks it against the server's own verification.

const computer = vi.hoisted(() => ({
  sessions: [] as Array<number>,
  tokens: [] as string[],
  posts: [] as string[],
}));

vi.mock('../../src/web/device.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/web/device.js')>();
  const key: DeviceKey = { privateKey: {} as CryptoKey, publicKey: 'cHVibGlj' };
  let kept: DeviceKey | null = null;
  return {
    ...real,
    loadDeviceKey: async () => kept,
    signNonce: async (_k: CryptoKey, nonce: string) => `signed:${nonce}`,
    browserDeviceDeps: (onStage: DeviceDeps['onStage']): DeviceDeps => ({
      post: async (path) => {
        computer.posts.push(path);
        if (path === '/api/device/register') return { status: 200, json: async () => ({ code: '123 456' }) };
        if (path === '/api/device/challenge') return { status: 200, json: async () => ({ nonce: 'n' }) };
        const status = computer.sessions.shift() ?? 403;
        return { status, json: async () => ({ token: computer.tokens.shift(), level: 'answer', name: 'Phone' }) };
      },
      load: async () => kept,
      save: async (k) => void (kept = k),
      newKey: async () => key,
      sign: async (_k, nonce) => `signed:${nonce}`,
      code: async () => '123 456',
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      onStage,
    }),
  };
});

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  sent: unknown[] = [];
  closed = false;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  message(m: unknown): void {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  fail(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  static last(): FakeSocket {
    const s = FakeSocket.instances.at(-1);
    if (!s) throw new Error('no socket was opened');
    return s;
  }
}

describe('the page on a phone', () => {
  let storage: Map<string, string>;
  let replaced: string[];
  let fetchCalls: Array<{ url: string; token: string | undefined }>;
  let unauthorized: boolean;
  let visibility: { state: string; listeners: Array<() => void> };

  const settle = async (ms = 0): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
  };

  async function start(hash: string): Promise<typeof import('../../src/web/store.js')> {
    vi.stubGlobal('location', { hash, pathname: '/', search: '', protocol: 'https:', host: '192.168.1.23:7718', hostname: '192.168.1.23' });
    const store = await import('../../src/web/store.js');
    store.startStore();
    return store;
  }

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    FakeSocket.instances = [];
    computer.sessions = [];
    computer.tokens = [];
    computer.posts = [];
    storage = new Map();
    replaced = [];
    fetchCalls = [];
    unauthorized = false;
    visibility = { state: 'visible', listeners: [] };
    vi.stubGlobal('document', {
      documentElement: { dataset: {} },
      get visibilityState() {
        return visibility.state;
      },
      addEventListener: (_type: string, cb: () => void) => void visibility.listeners.push(cb),
    });
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    });
    vi.stubGlobal('history', { replaceState: (_s: unknown, _t: string, url: string) => void replaced.push(url) });
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', async (url: string, init?: { headers?: Record<string, string> }) => {
      fetchCalls.push({ url, token: init?.headers?.['x-shellyard-token'] });
      if (unauthorized) {
        unauthorized = false;
        return { ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({ error: 'Unauthorized' }) };
      }
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({ profiles: [], models: [], saved: [], sounds: [], settings: {} }) };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('paired from the pairing page: shows its code until the computer allows it, then opens ShellYard with its session', async () => {
    storage.set('shellyard-token', 'f'.repeat(64)); // left by the earlier phone access
    computer.sessions = [202, 202, 200];
    computer.tokens = ['a'.repeat(64)];
    const store = await start(`#pair=${'0'.repeat(32)}`);
    await settle();
    expect(replaced).toEqual(['/']);
    expect(storage.has('shellyard-token')).toBe(false);
    expect(store.getState().phone).toEqual({ stage: 'waiting', code: '123 456' });
    expect(FakeSocket.instances).toHaveLength(0);

    await settle(4000);
    expect(store.getState().phone).toMatchObject({ stage: 'in', session: { level: 'answer' } });
    expect(store.getState().level).toBe('answer');
    expect(store.canControl()).toBe(false);
    expect(computer.posts[0]).toBe('/api/device/register');
    const ws = FakeSocket.last();
    expect(ws.url).toBe('wss://192.168.1.23:7718/ws');
    expect(ws.protocols).toEqual(['shellyard', `shellyard-token.${'a'.repeat(64)}`]);
    expect(fetchCalls.every((c) => c.token === 'a'.repeat(64))).toBe(true);
  });

  it("answers the connection's challenge with its key, and only that", async () => {
    computer.sessions = [200];
    computer.tokens = ['a'.repeat(64)];
    const store = await start(`#pair=${'0'.repeat(32)}`);
    await settle();
    const ws = FakeSocket.last();
    ws.open();
    // Not open until it has answered: the server takes nothing else before.
    expect(store.getState().connection).not.toBe('open');
    store.getSocket()?.send({ t: 'detach', id: 's1' });
    expect(ws.sent).toEqual([]);
    ws.message({ t: 'challenge', nonce: 'xyz' });
    await settle();
    expect(ws.sent[0]).toEqual({ t: 'proof', signature: 'signed:xyz' });
    expect(store.getState().connection).toBe('open');
  });

  it('says every minute that its page is on the screen, and not while it is in the background', async () => {
    computer.sessions = [200];
    computer.tokens = ['a'.repeat(64)];
    await start(`#pair=${'0'.repeat(32)}`);
    await settle();
    const ws = FakeSocket.last();
    ws.open();
    ws.message({ t: 'challenge', nonce: 'xyz' });
    await settle();
    const seen = (): number => ws.sent.filter((m) => (m as { t: string }).t === 'seen').length;
    expect(seen()).toBe(1);
    await settle(60_000);
    expect(seen()).toBe(2);
    visibility.state = 'hidden';
    await settle(180_000);
    expect(seen()).toBe(2);
    visibility.state = 'visible';
    for (const cb of visibility.listeners) cb();
    expect(seen()).toBe(3);
  });

  it('when its session is refused (12 hours on, or cut on the computer), signs in again and goes on with the new one', async () => {
    computer.sessions = [200, 200];
    computer.tokens = ['a'.repeat(64), 'b'.repeat(64)];
    const store = await start(`#pair=${'0'.repeat(32)}`);
    await settle();
    unauthorized = true;
    await store.refreshMeta();
    await settle();
    await store.refreshMeta();
    expect(fetchCalls.at(-1)!.token).toBe('b'.repeat(64));
    // The connection, lost meanwhile, comes back with the new session.
    FakeSocket.last().fail();
    await settle(1000);
    expect(FakeSocket.last().protocols).toEqual(['shellyard', `shellyard-token.${'b'.repeat(64)}`]);
  });

  it('not paired: says so, and opens nothing', async () => {
    const store = await start('');
    await settle();
    expect(store.getState().phone).toEqual({ stage: 'refused', why: 'not-paired' });
    expect(FakeSocket.instances).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });
});
