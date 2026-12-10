import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hookPingProof } from '../../src/server/auth.js';
import { loadConfig } from '../../src/server/config.js';
import { ClosedStore } from '../../src/server/closed.js';
import { createRequestHandler } from '../../src/server/http.js';
import { SessionManager } from '../../src/server/session-manager.js';
import { StoryStore } from '../../src/server/stories.js';
import { UsageStore } from '../../src/server/usage.js';
import { uncPath, WslConversations } from '../../src/server/wsl-conversations.js';
import type { Conversation, SessionInfo } from '../../src/shared/types.js';
import { fakePtyFactory, useTempHome } from '../helpers.js';

const TOKEN = 't'.repeat(64);
const HOOK_TOKEN = 'h'.repeat(64);
const PAGE = 'c'.repeat(32) + '.localhost';
const ID = '12345678-90ab-4cde-8f01-234567890abc';

describe('http api: Claude Code in WSL', () => {
  const home = useTempHome();
  let server: Server;
  let port = 0;
  let mgr: SessionManager;
  let wsl: WslConversations;
  let previousPath: string | undefined;
  let folders: Record<string, Conversation[]>;
  let hang = false;
  const file = (): string => join(home.dir(), 'wsl-claude.json');

  const call = (method: string, path: string, opts: { body?: string; headers?: Record<string, string>; hook?: boolean } = {}): Promise<{ status: number; json: () => any }> => {
    const headers: Record<string, string> = { host: `${PAGE}:${port}`, ...opts.headers };
    if (opts.hook) headers['x-shellyard-hook-token'] = HOOK_TOKEN;
    else headers['x-shellyard-token'] = TOKEN;
    if (opts.body !== undefined) headers['content-length'] = String(Buffer.byteLength(opts.body));
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(opts.body);
    });
  };

  beforeEach(async () => {
    // A stand-in for wsl.exe on PATH, so a wsl session starts on any machine (the terminal is fake).
    previousPath = process.env.PATH;
    const bin = join(home.dir(), 'fake-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, process.platform === 'win32' ? 'wsl.exe' : 'wsl'), '', { mode: 0o755 });
    process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;

    folders = {};
    server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    const stories = new StoryStore();
    mgr = new SessionManager({
      stories: () => stories.list(),
      ptyFactory: fakePtyFactory().factory,
      now: Date.now,
      config: () => loadConfig().config,
      port,
      hookToken: HOOK_TOKEN,
      hookScriptPath: '/h.js',
      statusScriptPath: '/s.js',
      builtins: () => [],
      gitOf: async () => null,
      headOf: () => null,
      wslProgram: 'wsl',
    });
    hang = false;
    wsl = new WslConversations({
      file: file(),
      now: Date.now,
      running: async () => ['Ubuntu'],
      list: (dir) => folders[dir] ?? [],
      // Answers later, as the share of a distribution does; or never, as a share that hangs.
      find: (id, dir) => (hang ? new Promise<Conversation | null>(() => undefined) : Promise.resolve(folders[dir]?.find((c) => c.id === id) ?? null)),
      locateTimeoutMs: 100,
    });
    server.on(
      'request',
      createRequestHandler({
        manager: mgr,
        stories,
        usage: new UsageStore({ now: Date.now, file: join(home.dir(), 'usage.json') }),
        closed: new ClosedStore({ now: Date.now, file: join(home.dir(), 'closed.json') }),
        wslConversations: wsl,
        port,
        pageHost: PAGE,
        token: TOKEN,
        hookToken: HOOK_TOKEN,
        webDir: join(home.dir(), 'web'),
        onShutdown: () => undefined,
      }),
    );
  });

  afterEach(async () => {
    process.env.PATH = previousPath;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const start = (command: string, args: string[]): SessionInfo => mgr.create({ kind: 'claude', command, args, cwd: home.dir() });
  const stop = (id: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    call('POST', `/api/hooks/${id}`, { hook: true, headers, body: JSON.stringify({ hook_event_name: 'Stop', session_id: ID, transcript_path: `/home/u/.claude/projects/p/${ID}.jsonl`, ...extra }) });
  const learned = (): unknown => (existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as { known: unknown }).known : null);

  it('learns where a WSL session keeps its conversations from the transcript its hooks name', async () => {
    const s = start('wsl', ['-d', 'Ubuntu', '--cd', '/home/u/p']);
    expect(s.error).toBeNull();
    expect((await stop(s.id)).status).toBe(204);
    expect(learned()).toEqual([{ distro: 'Ubuntu', dir: '/home/u/.claude/projects' }]);
  });

  it('takes the distribution from the hook when the command line does not name it', async () => {
    const s = start('wsl', []);
    await stop(s.id, {}, { 'x-shellyard-wsl-distro': 'Ubuntu' });
    expect(learned()).toEqual([{ distro: 'Ubuntu', dir: '/home/u/.claude/projects' }]);
  });

  it('learns nothing from a session that is not in WSL, or without a distribution', async () => {
    const plain = start(process.execPath, []);
    await stop(plain.id, {}, { 'x-shellyard-wsl-distro': 'Ubuntu' });
    const unnamed = start('wsl', []);
    await stop(unnamed.id);
    expect(learned()).toBeNull();
  });

  it('lists the conversations held in WSL with the others, saying which distribution holds them', async () => {
    folders[uncPath('Ubuntu', '/home/u/.claude/projects')] = [{ id: ID, title: 'In Linux', cwd: '/home/u/p', updatedAt: 5 }];
    wsl.learn('Ubuntu', `/home/u/.claude/projects/p/${ID}.jsonl`);
    const r = await call('GET', '/api/conversations');
    expect(r.status).toBe(200);
    expect(r.json()).toEqual([{ id: ID, title: 'In Linux', cwd: '/home/u/p', updatedAt: 5, wsl: 'Ubuntu', wslConfigDir: '/home/u/.claude', openIn: null }]);
  });

  it('continues a conversation held in WSL that no list showed: a page left open across a restart', async () => {
    folders[uncPath('Ubuntu', '/home/u/.claude/projects')] = [{ id: ID, title: 'In Linux', cwd: '/home/u/p', updatedAt: 5 }];
    wsl.learn('Ubuntu', `/home/u/.claude/projects/p/${ID}.jsonl`);
    const r = await call('POST', '/api/sessions', { body: JSON.stringify({ resume: ID }) });
    expect(r.status).toBe(201);
    expect(r.json()).toMatchObject({ kind: 'claude', command: 'wsl', resumed: true, error: null });
    expect(r.json().args.slice(0, 4)).toEqual(['-d', 'Ubuntu', '--cd', '/home/u/p']);

    // One that is nowhere is refused as before, and the same one is not opened twice.
    const missing = await call('POST', '/api/sessions', { body: JSON.stringify({ resume: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }) });
    expect(missing.json().error).toMatch(/Conversation not found/);
    const again = await call('POST', '/api/sessions', { body: JSON.stringify({ resume: ID }) });
    expect(again.json().error).toBeTruthy();
  });

  it('never continues the Windows copy of a conversation chosen in a distribution that does not answer', async () => {
    const onWindows: Conversation = { id: ID, title: 'On Windows', cwd: home.dir(), updatedAt: 9 };
    mgr.savedConversation = (id) => ({ ...onWindows, id });
    wsl.learn('Ubuntu', `/home/u/.claude/projects/p/${ID}.jsonl`);
    hang = true;
    const r = await call('POST', '/api/sessions', { body: JSON.stringify({ resume: ID, resumeWsl: 'Ubuntu' }) });
    expect(r.status).toBe(503);
    expect(r.json().error).toMatch(/Ubuntu is not answering yet\. Try again/);
    expect(mgr.list()).toEqual([]);

    // Answered, without it: not found, still not the Windows copy. (Another conversation: the look
    // for the first one is still out, and a click on it again waits for that same look.)
    hang = false;
    const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const missing = await call('POST', '/api/sessions', { body: JSON.stringify({ resume: other, resumeWsl: 'Ubuntu' }) });
    expect(missing.status).toBe(201);
    expect(missing.json()).toMatchObject({ status: 'exited', error: expect.stringMatching(/Conversation not found/) });
  });

  describe('the hook ping a shim in WSL asks before its hooks use curl', () => {
    const raw = (method: string, path: string, host = `127.0.0.1:${port}`): Promise<{ status: number; type: string; text: string }> =>
      new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, method, path, headers: { host } }, (res) => {
          let text = '';
          res.on('data', (d) => (text += d));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), text }));
        });
        req.on('error', reject);
        req.end();
      });
    const PING = '0123456789abcdef0123456789abcdef';

    it('answers, without any token, what only the holder of the hook token can', async () => {
      const r = await raw('GET', `/api/hook-ping/${PING}`);
      expect(r).toMatchObject({ status: 200, text: hookPingProof(HOOK_TOKEN, PING) });
      expect(r.type).toMatch(/^text\/plain/);
      expect(r.text).not.toContain(HOOK_TOKEN);
      expect(r.text).not.toBe(hookPingProof(TOKEN, PING));
      expect((await raw('GET', `/api/hook-ping/${'f'.repeat(32)}`)).text).not.toBe(r.text);
    });

    it('takes nothing but a ping of the expected shape, read, and from the expected host', async () => {
      expect((await raw('POST', `/api/hook-ping/${PING}`)).status).toBe(405);
      expect((await raw('GET', `/api/hook-ping/${PING}0`)).status).toBe(400);
      expect((await raw('GET', '/api/hook-ping/ABCDEF0123456789ABCDEF0123456789')).status).toBe(400);
      expect((await raw('GET', `/api/hook-ping/${PING}`, `evil.example:${port}`)).status).toBe(403);
    });
  });

  describe('a session brought back after a restart', () => {
    const report = (cost: number): string => JSON.stringify({ model: { id: 'claude-opus', display_name: 'Opus' }, cost: { total_cost_usd: cost }, context_window: { total_input_tokens: 10, total_output_tokens: 5 } });
    const back = (): SessionInfo => mgr.create({ kind: 'claude', command: 'wsl', args: ['-d', 'Ubuntu', '--', 'bash', '-lic', 'claude'], cwd: home.dir() }, { continueConversation: ID });
    const spent = async (): Promise<number> => (await call('GET', '/api/usage')).json().providers[0].today.costUsd;

    it('counts from where the conversation was when Linux continued it', async () => {
      const s = back();
      await call('POST', `/api/status/${s.id}`, { hook: true, body: report(4) });
      await call('POST', `/api/status/${s.id}`, { hook: true, body: report(4.5) });
      expect(await spent()).toBeCloseTo(0.5);
      expect(mgr.get(s.id)!.resumed).toBe(true);
    });

    it('counts everything when the shim says the conversation is a new one', async () => {
      const s = back();
      await call('POST', `/api/status/${s.id}`, { hook: true, headers: { 'x-shellyard-fresh': '1' }, body: report(0.25) });
      await call('POST', `/api/status/${s.id}`, { hook: true, headers: { 'x-shellyard-fresh': '1' }, body: report(0.75) });
      expect(await spent()).toBeCloseTo(0.75);
      expect(mgr.get(s.id)!.resumed).toBe(false);
    });

    it('counts from where the conversation was when the launcher itself continued it', async () => {
      const s = mgr.create({ kind: 'claude', command: 'wsl', args: ['-d', 'Ubuntu', '--', 'bash', '-lic', 'claude --continue'], cwd: home.dir() });
      expect(s.resumed).toBe(false);
      await call('POST', `/api/status/${s.id}`, { hook: true, headers: { 'x-shellyard-fresh': '0' }, body: report(4) });
      await call('POST', `/api/status/${s.id}`, { hook: true, headers: { 'x-shellyard-fresh': '0' }, body: report(4.5) });
      expect(await spent()).toBeCloseTo(0.5);
      expect(mgr.get(s.id)!.resumed).toBe(true);
    });
  });
});
