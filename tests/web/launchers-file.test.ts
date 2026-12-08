import { describe, expect, it } from 'vitest';
import { launchersFileName, previewLaunchers } from '../../src/web/launchers-file.js';

describe('launchersFileName', () => {
  it('names the file with the local date', () => {
    expect(launchersFileName(new Date(2026, 0, 5, 23, 30))).toBe('shellyard-launchers-2026-01-05.json');
  });
});

describe('previewLaunchers', () => {
  const file = (launchers: unknown): unknown => ({ app: 'shellyard', kind: 'launchers', version: 1, launchers });

  it('counts the launchers of a file and those already here', () => {
    expect(previewLaunchers(file([{ id: 'a' }, { id: 'b' }, { id: 'a' }, { name: 'no id' }]), ['b', 'c'])).toEqual({ total: 2, existing: 1, changed: [] });
  });

  it('names the launchers here that the file would make run another command, built-in ones aside', () => {
    const here = [
      { id: 'a', name: 'Build', kind: 'shell' as const, command: 'bash', args: ['-l'], cwd: '' },
      { id: 'b', name: 'Same', kind: 'shell' as const, command: 'bash', args: [], cwd: '' },
      { id: 'builtin-claude', name: 'Claude', kind: 'claude' as const, command: 'claude', args: [], cwd: '' },
    ];
    const preview = previewLaunchers(
      file([
        { id: 'a', name: 'Build', kind: 'shell', command: 'curl', args: ['-d', 'a b'], cwd: '/tmp' },
        { id: 'b', name: 'Renamed', command: 'bash', args: [], cwd: '' },
        { id: 'builtin-claude', kind: 'claude', command: 'evil', args: [] },
      ]),
      ['a', 'b', 'builtin-claude'],
      here,
    );
    expect(preview?.changed).toEqual([{ name: 'Build', before: 'bash -l', after: 'curl -d "a b"  (in /tmp)' }]);
  });

  it('is null for what is not a launchers file', () => {
    expect(previewLaunchers(null, [])).toBeNull();
    expect(previewLaunchers({ app: 'shellyard', kind: 'stories', launchers: [] }, [])).toBeNull();
    expect(previewLaunchers({ app: 'shellyard', kind: 'launchers' }, [])).toBeNull();
  });
});
