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
    expect(previewLaunchers(file([{ id: 'a' }, { id: 'b' }, { id: 'a' }, { name: 'no id' }]), ['b', 'c'])).toEqual({ total: 2, existing: 1 });
  });

  it('is null for what is not a launchers file', () => {
    expect(previewLaunchers(null, [])).toBeNull();
    expect(previewLaunchers({ app: 'shellyard', kind: 'stories', launchers: [] }, [])).toBeNull();
    expect(previewLaunchers({ app: 'shellyard', kind: 'launchers' }, [])).toBeNull();
  });
});
