import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const reportScript = resolve('src/hook/report.ts');

function runReport(env: Record<string, string>, args: string[], stdin = ''): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const base: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith('SHELLYARD_')) base[k] = v;
    }
    const child = spawn(process.execPath, ['--import', 'tsx', reportScript, ...args], { env: { ...base, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => done({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((r) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => r(b));
  });
}

describe('report script', () => {
  const received: Array<{ url?: string; token: unknown; body: string }> = [];
  const server = createServer(async (req, res) => {
    received.push({ url: req.url, token: req.headers['x-shellyard-hook-token'], body: await readBody(req) });
    res.writeHead(204).end();
  });
  let env: Record<string, string>;

  beforeEach(async () => {
    received.length = 0;
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    env = { SHELLYARD_PORT: String((server.address() as AddressInfo).port), SHELLYARD_SESSION_ID: 'abc-123', SHELLYARD_HOOK_TOKEN: 'secret' };
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  it('posts the JSON given as its last argument, as Codex notify does', async () => {
    const payload = '{"type":"agent-turn-complete","thread-id":"t"}';
    const result = await runReport(env, ['ignored', payload]);
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(received).toEqual([{ url: '/api/report/abc-123', token: 'secret', body: payload }]);
  });

  it('reads stdin when it is given no argument', async () => {
    await runReport(env, [], '{"type":"done"}');
    expect(received.map((r) => r.body)).toEqual(['{"type":"done"}']);
  });

  it('sends nothing that is not JSON, and still exits 0 silently', async () => {
    expect(await runReport(env, ['not json'])).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(received).toEqual([]);
  });

  it('does nothing outside a ShellYard session', async () => {
    expect(await runReport({}, ['{}'])).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(received).toEqual([]);
  });
});
