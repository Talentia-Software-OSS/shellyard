import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { accountFile, accountOf, AccountResolver, STALE_LOOKUP_MS, shortEmail } from '../../src/server/accounts.js';

const config = (o: Record<string, unknown>): string => JSON.stringify({ numStartups: 3, oauthAccount: o });

describe('accountOf', () => {
  it('keys an account by its id and organisation, and names it without the full email', () => {
    const a = accountOf(config({ accountUuid: 'u1', organizationUuid: 'o1', emailAddress: 'jane.doe@example.com', organizationName: 'Example Ltd' }))!;
    expect(a.key).toMatch(/^a:[0-9a-f]{16}$/);
    expect(a.label).toBe('Example Ltd · j…@example.com');
    expect(a.label).not.toContain('jane.doe');
    // The same account in another organisation has limits of its own.
    expect(accountOf(config({ accountUuid: 'u1', organizationUuid: 'o2' }))!.key).not.toBe(a.key);
    expect(accountOf(config({ accountUuid: 'u1', organizationUuid: 'o1' }))!.key).toBe(a.key);
  });

  it('names a personal organisation by the email alone', () => {
    expect(accountOf(config({ accountUuid: 'u', emailAddress: 'x@y.com', organizationName: "x@y.com's Organization" }))!.label).toBe('x…@y.com');
  });

  it('finds no account with an API key, no login, or a broken file', () => {
    expect(accountOf(JSON.stringify({ primaryApiKey: 'k' }))).toBeNull();
    expect(accountOf(config({ emailAddress: 'x@y.com' }))).toBeNull();
    expect(accountOf('{ broken')).toBeNull();
  });

  it('shortens an email to its first letter and domain', () => {
    expect(shortEmail('someone@corp.example')).toBe('s…@corp.example');
  });
});

describe('accountFile', () => {
  it('reads a WSL account from the distribution, by its Linux home', () => {
    expect(accountFile({ home: '/home/u', distro: 'Ubuntu' })!.file).toBe('\\\\wsl$\\Ubuntu\\home\\u\\.claude.json');
  });

  it('keeps two places apart when neither names an account', () => {
    const a = accountFile({ home: '/home/u', distro: 'Ubuntu' })!;
    const b = accountFile({ home: '/home/u', distro: 'Debian' })!;
    const c = accountFile({ home: 'C:\\Users\\u', distro: null })!;
    expect(new Set([a.fallbackKey, b.fallbackKey, c.fallbackKey]).size).toBe(3);
    for (const k of [a, b, c]) expect(k.fallbackKey).toMatch(/^loc:[0-9a-f]{16}$/);
  });

  it('never opens a network path, nor a relative or bad one', () => {
    expect(accountFile({ home: '\\\\evil\\share', distro: null })).toBeNull();
    expect(accountFile({ home: '//evil/share', distro: null })).toBeNull();
    expect(accountFile({ home: '\\\\?\\UNC\\evil\\share', distro: null })).toBeNull();
    expect(accountFile({ home: 'relative\\dir', distro: null })).toBeNull();
    expect(accountFile({ home: 'C:\\x\0y', distro: null })).toBeNull();
    expect(accountFile({ home: '/home/u', distro: '..\\evil' })).toBeNull();
    // \\wsl$\..\home\u: a name of dots alone passes the characters allowed, so a leading dot is refused.
    expect(accountFile({ home: '/home/u', distro: '..' })).toBeNull();
    expect(accountFile({ home: '/home/u', distro: '.' })).toBeNull();
    expect(accountFile({ home: '/home/u', distro: '.x' })).toBeNull();
    expect(accountFile({ home: '/home/u', distro: 'Ubuntu-22.04' })).not.toBeNull();
    expect(accountFile({ home: 'C:\\Users\\u', distro: 'Ubuntu' })).toBeNull();
    expect(accountFile({ home: `C:\\${'x'.repeat(2000)}`, distro: null })).toBeNull();
  });
});

describe('AccountResolver', () => {
  const home = { home: 'C:\\Users\\u', distro: null };

  const enoent = async (): Promise<never> => Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));

  it('reads a file again only when it changed; on Windows it looks at every report', async () => {
    let mtimeMs = 1;
    let text = config({ accountUuid: 'u1', organizationUuid: 'o' });
    let reads = 0;
    let stats = 0;
    const r = new AccountResolver({ stat: (async () => (stats++, { mtimeMs, size: text.length })) as never, readFile: async () => (reads++, text) });
    const first = await r.of(home);
    expect(await r.of(home)).toEqual(first);
    expect([stats, reads]).toEqual([2, 1]);
    // A /login to another account rewrites the file: the very next report sees it.
    text = config({ accountUuid: 'u2', organizationUuid: 'o' });
    mtimeMs = 2;
    expect((await r.of(home))!.key).not.toBe(first!.key);
    expect(reads).toBe(2);
  });

  it('sees a /login in WSL at the very next report, however soon', async () => {
    let mtimeMs = 1;
    let text = config({ accountUuid: 'w1' });
    const r = new AccountResolver({ stat: (async () => ({ mtimeMs, size: text.length })) as never, readFile: async () => text });
    const wsl = { home: '/home/u', distro: 'Ubuntu' };
    const first = await r.of(wsl);
    text = config({ accountUuid: 'w2' });
    mtimeMs = 2;
    expect((await r.of(wsl))!.key).not.toBe(first!.key);
  });

  it('gives up on a place that does not answer in time, and does not wait for it again while it hangs', async () => {
    let now = 0;
    let stats = 0;
    let answer: ((s: { mtimeMs: number; size: number }) => void) | undefined;
    const r = new AccountResolver({
      now: () => now,
      timeoutMs: 20,
      stat: (() => (++stats === 1 ? new Promise((res) => (answer = res)) : Promise.resolve({ mtimeMs: 1, size: 5 }))) as never,
      readFile: async () => config({ accountUuid: 'w' }),
    });
    const wsl = { home: '/home/u', distro: 'Ubuntu' };
    expect(await r.of(wsl)).toBeNull();
    // The look still hangs: a later report does not wait, nor start another.
    now += 50;
    const started = Date.now();
    expect(await r.of(wsl)).toBeNull();
    expect(Date.now() - started).toBeLessThan(15);
    expect(stats).toBe(1);
    // Once it answers, the account is known again.
    answer!({ mtimeMs: 1, size: 5 });
    await new Promise((res) => setTimeout(res, 0));
    expect((await r.of(wsl))!.key).toMatch(/^a:/);
    expect(stats).toBe(2);
  });

  it('looks again once a look has hung for long, and the late end of the old one leaves the new one alone', async () => {
    let now = 0;
    let stats = 0;
    let answer: ((s: { mtimeMs: number; size: number }) => void) | undefined;
    const r = new AccountResolver({
      now: () => now,
      timeoutMs: 20,
      stat: (() => (++stats === 1 ? new Promise((res) => (answer = res)) : Promise.resolve({ mtimeMs: 1, size: 5 }))) as never,
      readFile: async () => config({ accountUuid: 'w' }),
    });
    const wsl = { home: '/home/u', distro: 'Ubuntu' };
    expect(await r.of(wsl)).toBeNull();
    now += STALE_LOOKUP_MS;
    expect((await r.of(wsl))!.key).toMatch(/^a:/);
    expect(stats).toBe(2);
    answer!({ mtimeMs: 1, size: 5 });
    await new Promise((res) => setTimeout(res, 0));
    expect((await r.of(wsl))!.key).toMatch(/^a:/);
  });

  it('leaves at most one given-up look out, so that hung looks never take every file thread', async () => {
    let now = 0;
    let stats = 0;
    const r = new AccountResolver({ now: () => now, timeoutMs: 5, stat: (() => (stats++, new Promise(() => undefined))) as never });
    const wsl = { home: '/home/u', distro: 'Ubuntu' };
    expect(await r.of(wsl)).toBeNull();
    now += STALE_LOOKUP_MS;
    expect(await r.of(wsl)).toBeNull();
    expect(stats).toBe(2);
    // Both still hang: no third look, however long it waits, here or for another place.
    now += STALE_LOOKUP_MS * 10;
    expect(await r.of(wsl)).toBeNull();
    expect(await r.of({ home: '/home/v', distro: 'Debian' })).toBeNull();
    expect(stats).toBe(3);
    now += STALE_LOOKUP_MS;
    expect(await r.of({ home: '/home/v', distro: 'Debian' })).toBeNull();
    expect(stats).toBe(3);
  });

  it('files nothing under the place for a file read while it was being written', async () => {
    let text = '{"oauthAccount": {"accou';
    let mtimeMs = 1;
    let reads = 0;
    const r = new AccountResolver({ stat: (async () => ({ mtimeMs, size: text.length })) as never, readFile: async () => (reads++, text) });
    expect(await r.of(home)).toBeNull();
    // Not remembered: the same file is read again at the next report.
    text = config({ accountUuid: 'u' });
    expect((await r.of(home))!.key).toMatch(/^a:/);
    expect(reads).toBe(2);
    // Torn again after a change: the account known there still holds.
    text = '{"oauth';
    mtimeMs = 2;
    expect((await r.of(home))!.key).toMatch(/^a:/);
  });

  it('stands the place for the account when the file is missing or holds none, and remembers it', async () => {
    let stats = 0;
    const missing = new AccountResolver({ now: () => 0, stat: (async () => (stats++, enoent())) as never });
    const wsl = { home: '/home/u', distro: 'Ubuntu' };
    expect((await missing.of(wsl))!.key).toMatch(/^loc:/);
    expect((await missing.of(wsl))!.key).toMatch(/^loc:/);
    expect(stats).toBe(2);
    const apiKey = new AccountResolver({ stat: (async () => ({ mtimeMs: 1, size: 10 })) as never, readFile: async () => '{}' });
    expect((await apiKey.of(home))!.key).toMatch(/^loc:/);
  });

  it('tells nothing when the place does not answer, rather than a guess; what it knew still holds', async () => {
    let fail = true;
    const r = new AccountResolver({
      stat: (async () => (fail ? Promise.reject(Object.assign(new Error('busy'), { code: 'EIO' })) : { mtimeMs: 1, size: 5 })) as never,
      readFile: async () => config({ accountUuid: 'u' }),
    });
    expect(await r.of(home)).toBeNull();
    fail = false;
    const known = await r.of(home);
    expect(known!.key).toMatch(/^a:/);
    fail = true;
    expect(await r.of(home)).toEqual(known);
  });

  it('decodes the folder the status line sends, and checks what it decodes to', async () => {
    expect(accountFile({ home: 'C:%5CUsers%5CJ%C3%B6rg', distro: null })!.file).toBe(join('C:\\Users\\Jörg', '.claude.json'));
    expect(accountFile({ home: '%5C%5Cevil%5Cshare', distro: null })).toBeNull();
    expect(accountFile({ home: '%2F%2Fevil%2Fshare', distro: null })).toBeNull();
    expect(accountFile({ home: '%E0%A4%A', distro: null })).toBeNull();
  });

  it('does not read a file too large to be a config', async () => {
    let reads = 0;
    const r = new AccountResolver({ stat: (async () => ({ mtimeMs: 1, size: 64 * 1024 * 1024 })) as never, readFile: async () => (reads++, '{}') });
    expect((await r.of(home))!.key).toMatch(/^loc:/);
    expect(reads).toBe(0);
  });

  it('gives nothing for a place that is refused', async () => {
    expect(await new AccountResolver().of({ home: '\\\\evil\\share', distro: null })).toBeNull();
  });
});
