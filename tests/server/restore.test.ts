import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadRestorable, reopenEntry, saveRestorable, type RestoreEntry } from '../../src/server/restore.js';
import type { SessionManager } from '../../src/server/session-manager.js';
import type { Conversation, SessionInfo } from '../../src/shared/types.js';
import { removeDir } from '../helpers.js';

const ID = '0f0e0d0c-0b0a-4908-8706-050403020100';

/** A manager that only records what it is asked to create. */
function recorder() {
  const create = vi.fn((_req: unknown, _opts?: unknown) => ({ id: 's1' }) as SessionInfo);
  const manager = { create, profiles: () => [] } as unknown as SessionManager;
  return { manager, create };
}

const entry = (over: Partial<RestoreEntry>): RestoreEntry => ({
  kind: 'claude',
  profileId: null,
  name: 'Fix the parser',
  color: '#123456',
  cwd: 'C:\\Users\\u',
  command: 'wsl',
  args: ['-d', 'Ubuntu', '--cd', '/home/u/app'],
  storyId: null,
  model: null,
  conversationId: ID,
  ...over,
});

describe('reopenEntry', () => {
  it('lets Claude Code in WSL continue its conversation itself, without looking for it in Windows', () => {
    const { manager, create } = recorder();
    const find = vi.fn((_id: string): Conversation | null => null);
    reopenEntry(manager, entry({}), find);
    expect(find).not.toHaveBeenCalled();
    const [req, opts] = create.mock.calls[0]!;
    expect(req).toMatchObject({ kind: 'claude', command: 'wsl', args: ['-d', 'Ubuntu', '--cd', '/home/u/app'], cwd: 'C:\\Users\\u', resume: undefined });
    expect(opts).toEqual({ continueConversation: ID });
  });

  it('does the same whatever wsl is called, and passes nothing when there was no conversation yet', () => {
    const { manager, create } = recorder();
    const find = vi.fn((_id: string): Conversation | null => null);
    reopenEntry(manager, entry({ command: 'C:\\Windows\\System32\\wsl.exe', conversationId: null }), find);
    expect(find).not.toHaveBeenCalled();
    expect(create.mock.calls[0]![1]).toEqual({});
  });

  it('gives back the arguments the server gave Claude Code, and reads them from the saved list', () => {
    const { manager, create } = recorder();
    reopenEntry(manager, entry({ claudeArgs: ['--permission-mode', 'plan'] }), () => null);
    expect(create.mock.calls[0]![1]).toEqual({ continueConversation: ID, claudeArgs: ['--permission-mode', 'plan'] });
    reopenEntry(manager, entry({ command: 'claude', args: [], claudeArgs: ['--permission-mode', 'plan'] }), () => null);
    expect(create.mock.calls[1]![1]).toEqual({ claudeArgs: ['--permission-mode', 'plan'] });
    const file = join(mkdtempSync(join(tmpdir(), 'sy-restore-')), 'open.json');
    try {
      saveRestorable(file, [entry({ claudeArgs: ['--permission-mode', 'plan'] }), entry({})]);
      const [withArgs, without] = loadRestorable(file);
      expect(withArgs!.claudeArgs).toEqual(['--permission-mode', 'plan']);
      expect(without).not.toHaveProperty('claudeArgs');
      writeFileSync(file, JSON.stringify({ version: 1, sessions: [{ ...entry({}), claudeArgs: ['--x', 7, null] }] }));
      expect(loadRestorable(file)[0]!.claudeArgs).toEqual(['--x']);
    } finally {
      removeDir(join(file, '..'));
    }
  });

  it('resumes a Claude session in Windows only when its transcript is found there', () => {
    const { manager, create } = recorder();
    const found: Conversation = { id: ID, title: 't', cwd: 'C:\\x', updatedAt: 1 };
    reopenEntry(manager, entry({ command: 'claude', args: [] }), () => found);
    expect(create.mock.calls[0]![0]).toMatchObject({ resume: ID });
    expect(create.mock.calls[0]![1]).toEqual({});
    reopenEntry(manager, entry({ command: 'claude', args: [] }), () => null);
    expect(create.mock.calls[1]![0]).toMatchObject({ resume: undefined });
  });
});
