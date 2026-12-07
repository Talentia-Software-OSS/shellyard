import { createPublicKey, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deviceCode, proofMessage } from '../../src/server/lan.js';
import type { DeviceSession } from '../../src/shared/types.js';
import { deviceCodeOf, deviceSession, fromBase64, newDeviceKey, signNonce, takePairCode, toBase64, type DeviceDeps, type DeviceKey, type PhoneStage } from '../../src/web/device.js';

describe('the device key', () => {
  it('cannot be read out, not even by the page', async () => {
    const key = await newDeviceKey();
    expect(key.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', key.privateKey)).rejects.toThrow();
    expect(createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
  });

  it('signs a challenge as the server checks it', async () => {
    const key = await newDeviceKey();
    const signature = await signNonce(key.privateKey, 'nonce-1');
    const pub = createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' });
    expect(verify('sha256', proofMessage('nonce-1'), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64'))).toBe(true);
    expect(verify('sha256', proofMessage('nonce-2'), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64'))).toBe(false);
  });

  it('shows the same code as the computer does for its key', async () => {
    const key = await newDeviceKey();
    expect(await deviceCodeOf(key.publicKey)).toBe(deviceCode(key.publicKey));
    expect(await deviceCodeOf(key.publicKey)).toMatch(/^\d{3} \d{3}$/);
  });

  it('takes a pairing code from the address only as the server makes it', () => {
    const code = '0123456789abcdef'.repeat(2);
    expect(takePairCode(`#pair=${code}`)).toBe(code);
    expect(takePairCode(`pair=${code}`)).toBe(code);
    expect(takePairCode('#pair=XYZ')).toBeNull();
    expect(takePairCode(`#token=${code}`)).toBeNull();
    expect(takePairCode('')).toBeNull();
  });

  it('base64 both ways', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(Array.from(fromBase64(toBase64(bytes)))).toEqual([0, 1, 2, 250, 255]);
    expect(toBase64(bytes.buffer)).toBe(Buffer.from(bytes).toString('base64'));
  });
});

describe('a device getting in', () => {
  const PAIR = 'a'.repeat(32);
  const session: DeviceSession = { token: 't'.repeat(64), level: 'answer', name: 'Phone' };

  /** A computer answering by a script, and a key store in memory. */
  function device(answers: Record<string, Array<number | 'down'>>, stored: DeviceKey | null = null) {
    const stages: PhoneStage[] = [];
    const posts: Array<{ path: string; body: any }> = [];
    let kept = stored;
    const fresh: DeviceKey = { privateKey: {} as CryptoKey, publicKey: 'fresh' };
    const deps: DeviceDeps = {
      post: async (path, body) => {
        posts.push({ path, body });
        const status = answers[path]?.shift() ?? 500;
        if (status === 'down') throw new TypeError('Failed to fetch');
        return { status, json: async () => (path.endsWith('/challenge') ? { nonce: `n${posts.length}` } : path.endsWith('/session') ? session : { code: '123 456' }) };
      },
      load: async () => kept,
      save: async (k) => void (kept = k),
      newKey: async () => fresh,
      sign: async (k, nonce) => `${k.publicKey}:${nonce}`,
      code: async (pub) => `code-of-${pub}`,
      sleep: async () => undefined,
      onStage: (s) => void stages.push(s),
    };
    return { deps, stages, posts, kept: () => kept };
  }

  it('from the pairing page: registers a new key, waits to be allowed in, then signs in', async () => {
    const d = device({ '/api/device/register': [200], '/api/device/challenge': [200, 200, 200], '/api/device/session': [202, 202, 200] });
    expect(await deviceSession(d.deps, PAIR)).toEqual(session);
    expect(d.posts[0]).toEqual({ path: '/api/device/register', body: { code: PAIR, publicKey: 'fresh' } });
    expect(d.kept()?.publicKey).toBe('fresh');
    expect(d.stages).toEqual([{ stage: 'waiting', code: 'code-of-fresh' }, { stage: 'waiting', code: 'code-of-fresh' }, { stage: 'in', session }]);
    // Each session request carries the signature of the challenge just given.
    expect(d.posts[2]).toEqual({ path: '/api/device/session', body: { nonce: 'n2', signature: 'fresh:n2' } });
  });

  it('a pairing link used or run out says so, and keeps the key it had', async () => {
    const old: DeviceKey = { privateKey: {} as CryptoKey, publicKey: 'old' };
    const d = device({ '/api/device/register': [403] }, old);
    expect(await deviceSession(d.deps, PAIR)).toBeNull();
    expect(d.stages).toEqual([{ stage: 'refused', why: 'pairing-over' }]);
    expect(d.kept()).toBe(old);
  });

  it('registered already from another tab: goes on with the key kept', async () => {
    const kept: DeviceKey = { privateKey: {} as CryptoKey, publicKey: 'kept' };
    const d = device({ '/api/device/register': [409], '/api/device/challenge': [200], '/api/device/session': [200] }, kept);
    expect(await deviceSession(d.deps, PAIR)).toEqual(session);
    expect(d.posts[2]!.body.signature).toBe('kept:n2');
  });

  it('without a key, or refused, it is not let in', async () => {
    const none = device({});
    expect(await deviceSession(none.deps, null)).toBeNull();
    expect(none.stages).toEqual([{ stage: 'refused', why: 'not-paired' }]);
    expect(none.posts).toEqual([]);

    const key: DeviceKey = { privateKey: {} as CryptoKey, publicKey: 'k' };
    const removed = device({ '/api/device/challenge': [403] }, key);
    expect(await deviceSession(removed.deps, null)).toBeNull();
    expect(removed.stages).toEqual([{ stage: 'refused', why: 'not-paired' }]);

    const wrongKey = device({ '/api/device/challenge': [200], '/api/device/session': [403] }, key);
    expect(await deviceSession(wrongKey.deps, null)).toBeNull();
    expect(wrongKey.stages.at(-1)).toEqual({ stage: 'refused', why: 'not-paired' });
  });

  it('a computer that does not answer is tried again, and says so meanwhile', async () => {
    const key: DeviceKey = { privateKey: {} as CryptoKey, publicKey: 'k' };
    const d = device({ '/api/device/challenge': ['down', 'down', 200], '/api/device/session': [200] }, key);
    expect(await deviceSession(d.deps, null)).toEqual(session);
    expect(d.stages).toEqual([{ stage: 'unreachable' }, { stage: 'unreachable' }, { stage: 'in', session }]);
  });
});
