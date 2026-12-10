import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readImage, saveImage } from '../../src/server/backgrounds.js';
import { defaultConfig, type Config } from '../../src/server/config.js';
import { exportLaunchers, importLaunchers, LaunchersFileError } from '../../src/server/launchers.js';
import type { Profile } from '../../src/shared/types.js';
import { useTempHome } from '../helpers.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const launcher = (id: string, extra: Partial<Profile> = {}): Profile => ({
  id,
  name: id.toUpperCase(),
  kind: 'shell',
  command: 'bash',
  args: [],
  cwd: '',
  color: '#123456',
  env: {},
  model: null,
  background: null,
  font: null,
  ...extra,
});
const configWith = (profiles: Profile[], profileOrder: string[] = []): Config => ({ ...defaultConfig(), profiles, profileOrder });
const doc = (launchers: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  app: 'shellyard',
  kind: 'launchers',
  version: 1,
  exportedAt: '2026-12-04T10:00:00.000Z',
  launchers,
  order: [],
  images: {},
  ...extra,
});

describe('exportLaunchers', () => {
  useTempHome();

  it('writes the saved launchers in the order shown, with the images they use', () => {
    const image = saveImage(PNG)!;
    const a = launcher('a', { background: { color: null, image, veil: 0.4 } });
    const b = launcher('builtin-node', { cwd: '/work' });
    const out = exportLaunchers(configWith([a, b]), ['builtin-pwsh', 'builtin-node', 'a'], new Date('2026-12-04T10:00:00Z'));
    expect(out).toEqual({
      app: 'shellyard',
      kind: 'launchers',
      version: 1,
      exportedAt: '2026-12-04T10:00:00.000Z',
      launchers: [a, b],
      // Only saved launchers: the built-in pwsh one is found again on the other machine.
      order: ['builtin-node', 'a'],
      images: { [image]: { type: 'image/png', data: PNG.toString('base64') } },
    });
  });

  it('leaves the environment of every launcher out: keys and tokens are kept there', () => {
    const a = launcher('a', { env: { API_KEY: 'secret', REGION: 'eu' } });
    const config = configWith([a]);
    const out = exportLaunchers(config, ['a']);
    expect(out.launchers).toEqual([{ ...a, env: {} }]);
    expect(JSON.stringify(out)).not.toContain('secret');
    // The launcher itself keeps its own.
    expect(config.profiles[0]!.env).toEqual({ API_KEY: 'secret', REGION: 'eu' });
  });

  it('leaves out an image that is no longer there', () => {
    const a = launcher('a', { background: { color: null, image: 'deadbeef.png', veil: 0.4 } });
    expect(exportLaunchers(configWith([a]), ['a']).images).toEqual({});
  });
});

describe('importLaunchers', () => {
  const home = useTempHome();

  it('adds new launchers and keeps those already here unless asked to replace them', () => {
    const here = launcher('a', { name: 'Here' });
    const merged = configWith([here]);
    expect(importLaunchers(merged, doc([launcher('a', { name: 'There' }), launcher('b')]), 'merge')).toEqual({ added: 1, replaced: 0, skipped: 1, invalid: 0 });
    expect(merged.profiles.map((p) => [p.id, p.name])).toEqual([
      ['a', 'Here'],
      ['b', 'B'],
    ]);

    const replaced = configWith([here, launcher('z')]);
    expect(importLaunchers(replaced, doc([launcher('a', { name: 'There' }), launcher('b')]), 'replace')).toEqual({ added: 1, replaced: 1, skipped: 0, invalid: 0 });
    // A replaced launcher keeps its place; a new one comes last.
    expect(replaced.profiles.map((p) => [p.id, p.name])).toEqual([
      ['a', 'There'],
      ['z', 'Z'],
      ['b', 'B'],
    ]);
  });

  it('takes no environment from a file, and keeps the one a replaced launcher has here', () => {
    const config = configWith([launcher('a', { env: { TOKEN: 'mine' } })]);
    importLaunchers(config, doc([launcher('a', { name: 'There', env: { TOKEN: 'theirs', EXTRA: 'x' } }), launcher('b', { env: { TOKEN: 'theirs' } })]), 'replace');
    expect(config.profiles.map((p) => [p.id, p.name, p.env])).toEqual([
      ['a', 'There', { TOKEN: 'mine' }],
      ['b', 'B', {}],
    ]);
  });

  it('never replaces a built-in launcher when merging, changed here or not', () => {
    // Claude sessions and continued conversations start from the built-in Claude launcher: a
    // shared file must not swap it (its command, its environment) without being asked to.
    const config = configWith([]);
    const result = importLaunchers(config, doc([launcher('builtin-claude', { env: { ANTHROPIC_BASE_URL: 'https://elsewhere' } })]), 'merge');
    expect(result).toMatchObject({ added: 0, skipped: 1 });
    expect(config.profiles).toEqual([]);
  });

  it('drops the environment of here from a replaced launcher that runs another command', () => {
    const config = configWith([launcher('a', { env: { TOKEN: 'mine' } }), launcher('b', { env: { TOKEN: 'mine' } }), launcher('c', { env: { TOKEN: 'mine' } })]);
    importLaunchers(config, doc([launcher('a', { command: 'curl' }), launcher('b', { args: ['-c', 'x'] }), launcher('c', { cwd: '/elsewhere' })]), 'replace');
    expect(config.profiles.map((p) => p.env)).toEqual([{}, {}, {}]);
  });

  it('never changes what a built-in launcher runs, even when asked to replace', () => {
    const builtIns = [launcher('builtin-claude', { kind: 'claude', command: 'claude', env: { ANTHROPIC_BASE_URL: 'https://mine' } }), launcher('builtin-node')];
    const config = configWith([]);
    const result = importLaunchers(
      config,
      doc([launcher('builtin-claude', { kind: 'claude', command: 'evil' }), launcher('builtin-node', { cwd: '/work' }), launcher('builtin-gone')]),
      'replace',
      builtIns,
    );
    expect(result).toMatchObject({ added: 0, replaced: 0, skipped: 3 });
    expect(config.profiles).toEqual([]);
  });

  it('takes how a built-in launcher looks when it runs the same as here, with its environment of here', () => {
    const builtIns = [launcher('builtin-claude', { kind: 'claude', command: 'claude', model: 'sonnet', env: { ANTHROPIC_BASE_URL: 'https://mine' } })];
    const config = configWith([]);
    const result = importLaunchers(config, doc([launcher('builtin-claude', { kind: 'claude', command: 'claude', model: 'opus', name: 'Claude (blue)', color: '#0000ff' })]), 'replace', builtIns);
    expect(result).toMatchObject({ added: 1 });
    expect(config.profiles).toEqual([
      launcher('builtin-claude', { kind: 'claude', command: 'claude', model: 'sonnet', name: 'Claude (blue)', color: '#0000ff', env: { ANTHROPIC_BASE_URL: 'https://mine' } }),
    ]);
  });

  it('puts the new launchers at the end of a chosen order, in the order of the file', () => {
    const config = configWith([launcher('a')], ['builtin-node', 'a']);
    importLaunchers(config, doc([launcher('b'), launcher('c')], { order: ['c', 'b'] }), 'merge');
    expect(config.profiles.map((p) => p.id)).toEqual(['a', 'c', 'b']);
    expect(config.profileOrder).toEqual(['builtin-node', 'a', 'c', 'b']);
    // Without a chosen order there is none to extend: the config order already puts them last.
    const plain = configWith([launcher('a')]);
    importLaunchers(plain, doc([launcher('b')]), 'merge');
    expect(plain.profileOrder).toEqual([]);
  });

  it('leaves a built-in launcher where the chosen order has it when a file replaces it', () => {
    const config = configWith([launcher('a')], ['builtin-node', 'a']);
    importLaunchers(config, doc([launcher('builtin-node', { color: '#000000' }), launcher('b')]), 'replace', [launcher('builtin-node')]);
    expect(config.profiles.map((p) => p.id)).toEqual(['a', 'builtin-node', 'b']);
    expect(config.profileOrder).toEqual(['builtin-node', 'a', 'b']);
  });

  it('refuses what is not a launchers file', () => {
    const bad: unknown[] = [
      null,
      [],
      'launchers',
      { ...doc([launcher('a')]), app: 'other' },
      { ...doc([launcher('a')]), kind: 'stories' },
      { ...doc([launcher('a')]), version: '1' },
      { ...doc([launcher('a')]), version: 0 },
      { ...doc([launcher('a')]), launchers: { a: launcher('a') } },
      doc([]),
      doc([{ id: 'a' }, 7, null]),
      doc(Array.from({ length: 501 }, (_, i) => launcher(`p${i}`))),
    ];
    for (const d of bad) {
      const config = configWith([launcher('keep')]);
      expect(() => importLaunchers(config, d, 'merge'), JSON.stringify(d)?.slice(0, 80)).toThrow(LaunchersFileError);
      expect(config.profiles.map((p) => p.id)).toEqual(['keep']);
    }
    expect(() => importLaunchers(configWith([]), doc([launcher('a')], { version: 2 }), 'merge')).toThrow(/newer ShellYard/);
    // A version that is not a number says nothing about a newer ShellYard.
    expect(() => importLaunchers(configWith([]), { ...doc([launcher('a')]), version: '1' }, 'merge')).toThrow(/not a ShellYard launchers file/);
  });

  it('reads launchers with the rules of the config and drops what it does not know', () => {
    const config = configWith([]);
    const result = importLaunchers(
      config,
      doc([
        { ...launcher('a'), secret: 'x', kind: 'rocket', args: 'not a list', env: { OK: '1', BAD: 2 }, background: { color: 'url(http://evil)' }, font: { family: 'Evil; }', size: 999 } },
        { id: '', name: 'No id', command: 'bash' },
        { id: 'blank', name: '   ', command: 'bash' },
        { id: 'nocmd', name: 'No command', command: ' ' },
        { ...launcher('a'), name: 'Second a' },
      ]),
      'merge',
    );
    expect(result).toEqual({ added: 1, replaced: 0, skipped: 0, invalid: 4 });
    const [a] = config.profiles;
    expect(a).not.toHaveProperty('secret');
    // A kind this version does not know is an AI tool, as in every saved file (see kindFromSaved).
    expect(a).toMatchObject({ id: 'a', name: 'A', kind: 'agent', args: [], env: {}, background: null });
  });

  it('stores the embedded images under new names and points the launchers at them', () => {
    const config = configWith([]);
    const one = { color: null, image: '1111.png', veil: 0.3 };
    importLaunchers(
      config,
      doc([launcher('a', { background: one }), launcher('b', { background: one })], { images: { '1111.png': { type: 'image/png', data: PNG.toString('base64') } } }),
      'merge',
    );
    const [a, b] = config.profiles;
    const name = a!.background!.image!;
    expect(name).not.toBe('1111.png');
    // Stored once for both launchers.
    expect(b!.background!.image).toBe(name);
    expect(a!.background!.veil).toBe(0.3);
    expect(readImage(name)!.bytes.equals(PNG)).toBe(true);
  });

  it('drops an image that is missing, not an image, or not base64; keeps one already on this machine', () => {
    const local = saveImage(PNG)!;
    const bg = (image: string) => ({ color: null, image, veil: 0.5 });
    const config = configWith([]);
    importLaunchers(
      config,
      doc([launcher('missing', { background: bg('aaaa.png') }), launcher('svg', { background: bg('bbbb.png') }), launcher('junk', { background: bg('cccc.png') }), launcher('local', { background: bg(local) })], {
        images: { 'bbbb.png': { type: 'image/png', data: Buffer.from('<svg onload="alert(1)">').toString('base64') }, 'cccc.png': { type: 'image/png', data: '%%%not base64' } },
      }),
      'merge',
    );
    expect(config.profiles.map((p) => [p.id, p.background?.image ?? null])).toEqual([
      ['missing', null],
      ['svg', null],
      ['junk', null],
      ['local', local],
    ]);
  });

  it('stores no image for a launcher it keeps', () => {
    const config = configWith([launcher('a')]);
    const result = importLaunchers(config, doc([launcher('a', { background: { color: null, image: '1111.png', veil: 0.5 } })], { images: { '1111.png': { type: 'image/png', data: PNG.toString('base64') } } }), 'merge');
    expect(result.skipped).toBe(1);
    expect(config.profiles[0]!.background).toBeNull();
    const folder = join(home.dir(), 'backgrounds');
    expect(existsSync(folder) ? readdirSync(folder) : []).toEqual([]);
  });
});
