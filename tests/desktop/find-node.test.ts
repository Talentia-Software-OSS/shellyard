import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain JavaScript module of the desktop app, without types
import { realNode, rememberedRealNode } from '../../desktop/find-node.js';

describe('realNode', () => {
  it('asks a Windows node.exe for the program that really runs, with its console hidden', () => {
    const run = vi.fn(() => `${process.execPath}\r\n`);
    const shim = 'C:\\Users\\me\\AppData\\Local\\nvm\\.nodejs\\node.exe';
    const real = realNode(shim, 'win32', run);
    // The test's own node stands in for the real one: it exists, whatever the system.
    expect(real).toBe(process.platform === 'win32' ? process.execPath : shim);
    expect(run).toHaveBeenCalledWith(shim, ['-p', 'process.execPath'], expect.objectContaining({ windowsHide: true }));
  });

  it('keeps the program found when the answer is not a node.exe that exists', () => {
    const shim = 'C:\\nvm\\node.exe';
    expect(realNode(shim, 'win32', () => 'C:\\nowhere\\node.exe')).toBe(shim);
    expect(realNode(shim, 'win32', () => 'relative\\node.exe')).toBe(shim);
    expect(realNode(shim, 'win32', () => 'Welcome to nvm!')).toBe(shim);
    expect(
      realNode(shim, 'win32', () => {
        throw new Error('timed out');
      }),
    ).toBe(shim);
  });

  it('says why it keeps the program found', () => {
    const why = vi.fn();
    realNode('C:\\nvm\\node.exe', 'win32', () => 'Welcome to nvm!', why);
    expect(why).toHaveBeenCalledWith(expect.stringContaining('Welcome to nvm!'));
  });

  it('keeps an answer for the life of the app', () => {
    const real = 'C:\\real\\node.exe';
    const resolve = vi.fn(() => real);
    const remembered = rememberedRealNode(resolve, vi.fn());
    remembered('C:\\nvm\\node.exe');
    expect(remembered('C:\\nvm\\node.exe')).toBe(real);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('asks again after a fallback, and logs it once', () => {
    const log = vi.fn();
    const resolve = vi.fn((node: string, _p: unknown, _r: unknown, onFallback: (why: string) => void) => (onFallback('timed out'), node));
    const remembered = rememberedRealNode(resolve, log);
    const shim = 'C:\\nvm\\node.exe';
    expect(remembered(shim)).toBe(shim);
    expect(remembered(shim)).toBe(shim);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('asks nothing elsewhere than on Windows, nor without a program', () => {
    const run = vi.fn();
    expect(realNode('/usr/local/bin/node', 'darwin', run)).toBe('/usr/local/bin/node');
    expect(realNode(null, 'win32', run)).toBe(null);
    expect(run).not.toHaveBeenCalled();
  });
});
