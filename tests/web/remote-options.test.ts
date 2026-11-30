import { describe, expect, it } from 'vitest';
import type { RemoteBranch } from '../../src/shared/types.js';
import { chosenBranch, remoteOnly, remoteOption } from '../../src/web/worktrees.js';

const rb = (remote: string, name: string): RemoteBranch => ({ remote, name, ref: `${remote}/${name}` });

describe('remoteOnly', () => {
  it('keeps the remote branches no local branch has the name of, one per name, origin first, sorted', () => {
    const remote = [rb('fork', 'feat/b'), rb('origin', 'main'), rb('origin', 'feat/b'), rb('fork', 'feat/a')];
    expect(remoteOnly(remote, ['main'])).toEqual([rb('fork', 'feat/a'), rb('origin', 'feat/b')]);
  });

  it('is empty without remote branches', () => {
    expect(remoteOnly([], ['main'])).toEqual([]);
  });
});

describe('chosenBranch', () => {
  const remote = [rb('origin', 'feat/x')];

  it('reads a local branch by its name', () => {
    expect(chosenBranch('main', remote)).toEqual({ branch: 'main' });
  });

  it('reads a remote branch as a local one of the same name tracking it', () => {
    expect(chosenBranch(remoteOption(remote[0]!), remote)).toEqual({ branch: 'feat/x', track: 'origin/feat/x' });
  });

  it('is null for a remote branch no longer known', () => {
    expect(chosenBranch(remoteOption(rb('origin', 'gone')), remote)).toBeNull();
  });
});
