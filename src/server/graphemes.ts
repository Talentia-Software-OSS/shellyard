import { createRequire } from 'node:module';
import type graphemesPkg from '@xterm/addon-unicode-graphemes';

const require = createRequire(import.meta.url);

/**
 * Loads @xterm/addon-unicode-graphemes without the hang it can cause in Node.
 *
 * When it loads, the addon decodes its Unicode tables with Buffer.from(data, 'base64') and then
 * reads their header through new DataView(buffer.buffer), from byte 0 of the ArrayBuffer. A
 * small Buffer is a slice of Node's shared pool, so once anything else has taken bytes from that
 * pool, the header is read from those other bytes. With a wrong table size the inflate that
 * follows either decodes wrong tables (wrong character widths) or reads past its input and loops
 * forever, at 100% CPU, before the server ever listens: shellyard 0.2.9 froze on start (even for
 * --version) on Node 20, and the same bytes freeze Node 26. Which happens depends only on what
 * was loaded before.
 *
 * Without Buffer the addon takes its browser path, atob into a Uint8Array of its own, which
 * starts at byte 0. require is synchronous, so nothing else runs while Buffer is hidden.
 */
export function loadGraphemesAddon(): typeof graphemesPkg {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
  Object.defineProperty(globalThis, 'Buffer', { value: undefined, configurable: true, writable: true });
  try {
    return require('@xterm/addon-unicode-graphemes') as typeof graphemesPkg;
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'Buffer', descriptor);
    else delete (globalThis as { Buffer?: unknown }).Buffer;
  }
}

export const { UnicodeGraphemesAddon } = loadGraphemesAddon();
