import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readServerState } from '../../src/server/config.js';
import { reportUncaught, startServer, type RunningServer } from '../../src/server/index.js';
import { fakePtyFactory, useTempHome } from '../helpers.js';

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

describe('startServer', () => {
  const home = useTempHome();
  const running: RunningServer[] = [];
  const start = async (port: number): Promise<RunningServer> => {
    const s = await startServer({ port, ptyFactory: fakePtyFactory().factory, quiet: true });
    running.push(s);
    return s;
  };
  afterEach(async () => {
    for (const s of running.splice(0)) await s.stop();
  });

  it('writes its state file, answers health, and cleans up on stop', async () => {
    const port = await freePort();
    const s = await start(port);
    expect(s.port).toBe(port);
    const state = readServerState();
    expect(state).toMatchObject({ pid: process.pid, port, token: s.token });
    expect(state!.hookToken).toMatch(/^[0-9a-f]{64}$/);
    expect(state!.hookToken).not.toBe(state!.token);
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    const pkgVersion = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
    expect(await res.json()).toEqual({ ok: true, app: 'shellyard', version: pkgVersion });

    await s.stop();
    running.length = 0;
    expect(readServerState()).toBeNull();
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  });

  it('starts even when the folder of the error reports cannot be made', async () => {
    writeFileSync(join(home.dir(), 'errors'), 'a file, not a folder');
    const s = await start(await freePort());
    expect(s.errors.report({ source: 'server', error: 'x' })).toBeNull();
  });

  it('with no server running, counts a repeated uncaught error in one report', () => {
    const boom = (): Error => new Error('during shutdown');
    const first = reportUncaught('server', boom(), 'uncaught exception');
    expect(first).not.toBeNull();
    for (let i = 0; i < 30; i++) expect(reportUncaught('server', boom(), 'uncaught exception')).toBe(first);
    expect(readdirSync(join(home.dir(), 'errors'))).toHaveLength(1);
  });

  it('never switches phone access on by itself, even when an earlier version saved it on', async () => {
    const lanPort = await freePort();
    writeFileSync(join(home.dir(), 'config.json'), JSON.stringify({ lan: { enabled: true, port: lanPort } }));
    const s = await start(await freePort());
    const lan = await new Promise<{ enabled: boolean }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: s.port, path: '/api/lan', headers: { host: `${s.pageHost}:${s.port}`, 'x-shellyard-token': s.token } }, (res) => {
        let text = '';
        res.on('data', (d) => (text += String(d)));
        res.on('end', () => resolve(JSON.parse(text)));
      });
      req.on('error', reject);
      req.end();
    });
    expect(lan.enabled).toBe(false);
    const ips = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).filter((a) => a.family === 'IPv4').map((a) => a.address));
    for (const ip of ips) {
      const reached = await new Promise<boolean>((resolve) => {
        const c = connect(lanPort, ip, () => (c.destroy(), resolve(true)));
        c.on('error', () => resolve(false));
      });
      expect(reached, ip).toBe(false);
    }
    expect(JSON.parse(readFileSync(join(home.dir(), 'config.json'), 'utf8')).lan.enabled).toBe(true); // left as it was, but ignored
  });

  it('listens on loopback only', async () => {
    const s = await start(await freePort());
    expect(s.address).toBe('127.0.0.1');
  });

  it('moves to another port when the requested one is taken', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const taken = (blocker.address() as AddressInfo).port;
    try {
      const s = await start(taken);
      expect(s.port).not.toBe(taken);
      expect(s.port).toBeGreaterThan(taken);
      expect(s.port).toBeLessThanOrEqual(taken + 50);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it('on stop, leaves alone a state file that belongs to another server', async () => {
    const s = await start(await freePort());
    const other = { pid: 4242, port: 1, token: 'x', hookToken: 'y', startedAt: 1 };
    writeFileSync(join(home.dir(), 'server.json'), JSON.stringify(other));
    await s.stop();
    running.length = 0;
    expect(readServerState()).toEqual(other);
  });

  it('starts with defaults when config.json is corrupt', async () => {
    writeFileSync(join(home.dir(), 'config.json'), '{broken');
    const s = await start(await freePort());
    const res = await fetch(`http://127.0.0.1:${s.port}/api/meta`, { headers: { 'x-shellyard-token': s.token } });
    expect((await res.json()).models).toEqual(['opus', 'sonnet', 'haiku']);
  });

  it('applies hook events end to end with the hook token from the state file', async () => {
    const s = await start(await freePort());
    const headers = { 'x-shellyard-token': s.token, 'content-type': 'application/json' };
    const created = await fetch(`http://127.0.0.1:${s.port}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'claude', command: process.execPath, cwd: home.dir() }),
    });
    const session = await created.json();
    const hook = await fetch(`http://127.0.0.1:${s.port}/api/hooks/${session.id}`, {
      method: 'POST',
      headers: { 'x-shellyard-hook-token': readServerState()!.hookToken },
      body: JSON.stringify({ hook_event_name: 'Stop' }),
    });
    expect(hook.status).toBe(204);
    const list = await (await fetch(`http://127.0.0.1:${s.port}/api/sessions`, { headers })).json();
    expect(list[0]).toMatchObject({ status: 'attention', reason: 'finished' });
  });
});

