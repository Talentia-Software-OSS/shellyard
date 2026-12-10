import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const graphemes = pathToFileURL(resolve('src/server/graphemes.ts')).href;

// Puts a table size of 100 at byte 8 of a fresh Buffer pool, where the addon reads its table
// header when Buffer.from hands it a slice of that pool, then loads the addon again from scratch,
// with nothing in between that could take a new pool. Loaded straight from Buffer.from, the addon
// then decodes wrong tables (an emoji one cell wide), or with other bytes loops forever;
// loadGraphemesAddon has to load it right whatever the pool holds.
const script = `
import { createRequire } from 'node:module';
const { loadGraphemesAddon } = await import(${JSON.stringify(graphemes)});
const { default: headless } = await import('@xterm/headless');
const require = createRequire(${JSON.stringify(graphemes)});
delete require.cache[require.resolve('@xterm/addon-unicode-graphemes')];
let first = Buffer.allocUnsafe(1);
while (first.byteOffset !== 0) first = Buffer.allocUnsafe(1);
new Uint8Array(first.buffer, 0, 16).set([0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 1, 2, 3, 4]);
const { UnicodeGraphemesAddon } = loadGraphemesAddon();
const term = new headless.Terminal({ allowProposedApi: true });
term.loadAddon(new UnicodeGraphemesAddon());
term.unicode.activeVersion = '15-graphemes';
term.write('\\u{1F600}a', () => { console.log(term.buffer.active.cursorX, Buffer.isBuffer(Buffer.from('x'))); process.exit(0); });
`;

describe('loadGraphemesAddon', () => {
  it('loads the addon whatever the Buffer pool already holds', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(run.error, 'the addon hung while loading').toBeUndefined();
    expect(run.stderr).toBe('');
    // An emoji takes two cells and the "a" one more: the tables were decoded right. And Buffer
    // is back once the addon is loaded.
    expect(run.stdout.trim()).toBe('3 true');
  });
});
