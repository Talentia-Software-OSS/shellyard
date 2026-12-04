import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain JavaScript module of the desktop app, without types
import { realNode } from '../../desktop/find-node.js';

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

  it('asks nothing elsewhere than on Windows, nor without a program', () => {
    const run = vi.fn();
    expect(realNode('/usr/local/bin/node', 'darwin', run)).toBe('/usr/local/bin/node');
    expect(realNode(null, 'win32', run)).toBe(null);
    expect(run).not.toHaveBeenCalled();
  });
});
