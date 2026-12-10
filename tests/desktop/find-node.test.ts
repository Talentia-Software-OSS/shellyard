import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain JavaScript module of the desktop app, without types
import { findNode, realNode, rememberedRealNode } from '../../desktop/find-node.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, relative } from 'node:path';

describe('realNode', () => {
  it('asks a Windows node.exe for the program that really runs, with its console hidden', async () => {
    const run = vi.fn(() => `${process.execPath}\r\n`);
    const shim = 'C:\\Users\\me\\AppData\\Local\\nvm\\.nodejs\\node.exe';
    const real = await realNode(shim, 'win32', run);
    // The test's own node stands in for the real one: it exists, whatever the system.
    expect(real).toBe(process.platform === 'win32' ? process.execPath : shim);
    expect(run).toHaveBeenCalledWith(shim, ['-p', 'process.execPath'], expect.objectContaining({ windowsHide: true }));
  });

  it('keeps the program found when the answer is not a node.exe that exists', async () => {
    const shim = 'C:\\nvm\\node.exe';
    expect(await realNode(shim, 'win32', () => 'C:\\nowhere\\node.exe')).toBe(shim);
    expect(await realNode(shim, 'win32', () => 'relative\\node.exe')).toBe(shim);
    expect(await realNode(shim, 'win32', () => 'Welcome to nvm!')).toBe(shim);
    expect(
      await realNode(shim, 'win32', () => {
        throw new Error('timed out');
      }),
    ).toBe(shim);
    expect(await realNode(shim, 'win32', () => Promise.reject(new Error('timed out')))).toBe(shim);
  });

  it('never holds up the thread it is asked on', async () => {
    let answer: (out: string) => void = () => undefined;
    const asked = realNode('C:\\nvm\\node.exe', 'win32', () => new Promise<string>((res) => (answer = res)));
    let done = false;
    void asked.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    answer('Welcome to nvm!');
    expect(await asked).toBe('C:\\nvm\\node.exe');
  });

  it('says why it keeps the program found', async () => {
    const why = vi.fn();
    await realNode('C:\\nvm\\node.exe', 'win32', () => 'Welcome to nvm!', why);
    expect(why).toHaveBeenCalledWith(expect.stringContaining('Welcome to nvm!'));
  });

  it('keeps an answer for the life of the app', async () => {
    const real = 'C:\\real\\node.exe';
    const resolve = vi.fn(() => real);
    const remembered = rememberedRealNode(resolve, vi.fn());
    remembered('C:\\nvm\\node.exe');
    expect(await remembered('C:\\nvm\\node.exe')).toBe(real);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('asks again after a fallback, and logs it once', async () => {
    const log = vi.fn();
    const resolve = vi.fn((node: string, _p: unknown, _r: unknown, onFallback: (why: string) => void) => (onFallback('timed out'), node));
    const remembered = rememberedRealNode(resolve, log);
    const shim = 'C:\\nvm\\node.exe';
    expect(await remembered(shim)).toBe(shim);
    expect(await remembered(shim)).toBe(shim);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('asks nothing elsewhere than on Windows, nor without a program', async () => {
    const run = vi.fn();
    expect(await realNode('/usr/local/bin/node', 'darwin', run)).toBe('/usr/local/bin/node');
    expect(await realNode(null, 'win32', run)).toBe(null);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('findNode', () => {
  it('skips a relative PATH entry, whose node would depend on the folder the app runs in', () => {
    // Under the working folder: from the temporary one, on another drive (CI), no relative path leads.
    const dir = mkdtempSync(join(process.cwd(), '.find-node-test-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const name = process.platform === 'win32' ? 'node.exe' : 'node';
      writeFileSync(join(bin, name), '');
      const rel = relative(process.cwd(), bin);
      expect(findNode({ PATH: rel }, process.platform)).toBeNull();
      expect(findNode({ PATH: [rel, bin].join(delimiter) }, process.platform)).toBe(join(bin, name));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
