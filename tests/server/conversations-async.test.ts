import { mkdirSync, openSync, readSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findConversation, findConversationAsync, listConversations, listConversationsAsync } from '../../src/server/conversations.js';
import { useTempHome } from '../helpers.js';

// The blocking reads are watched: over the share of WSL one of them can hold up the whole server.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync), readSync: vi.fn(actual.readSync) };
});

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';

describe('reading conversations without blocking', () => {
  const home = useTempHome();
  let root = '';

  const user = (text: unknown, cwd = 'C:\\work\\app'): unknown => ({ type: 'user', message: { role: 'user', content: text }, cwd, sessionId: 'x' });
  const title = (t: string): unknown => ({ type: 'ai-title', aiTitle: t });
  const filler = { type: 'api-request-blob', blob: 'x'.repeat(200_000) };
  const when = new Date(Date.now() - 60_000);

  /** The same transcripts in a projects folder of their own: what was read of one is not reused for another. */
  function projects(name: string): string {
    const dir = join(root, name);
    const write = (project: string, id: string, lines: unknown[], minutesAgo: number): void => {
      mkdirSync(join(dir, project), { recursive: true });
      const file = join(dir, project, `${id}.jsonl`);
      writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
      const at = new Date(when.getTime() - minutesAgo * 60_000);
      utimesSync(file, at, at);
    };
    write('proj-a', ID_A, [{ type: 'mode' }, '{ broken json', user([{ type: 'image' }, { type: 'text', text: 'Fix the export bug' }]), title('First'), title('Export "bug" fix')], 3);
    write('proj-b', ID_B, [user('Big one', '/srv/big'), ...Array.from({ length: 30 }, () => filler), title('Title near the end'), filler], 2);
    write('proj-c', ID_C, [{ type: 'mode' }, { type: 'attachment', cwd: 'C:\\x' }], 1);
    return dir;
  }

  beforeEach(() => {
    root = home.dir();
    vi.mocked(openSync).mockClear();
    vi.mocked(readSync).mockClear();
  });

  it('lists the same conversations as the blocking reading, without a blocking read', async () => {
    const listed = await listConversationsAsync({ dir: projects('async') });
    expect(openSync).not.toHaveBeenCalled();
    expect(readSync).not.toHaveBeenCalled();
    expect(listed.map((c) => c.id)).toEqual([ID_B, ID_A]);
    expect(listed).toEqual(listConversations({ dir: projects('sync') }));
    expect(readSync).toHaveBeenCalled(); // the blocking reading did read, so the watch is real
  });

  it('opens no more transcripts than the limit asks for', async () => {
    const dir = projects('limited');
    const listed = await listConversationsAsync({ dir, limit: 1 });
    expect(listed.map((c) => c.id)).toEqual([ID_B]);
    // ID_A was never read: the blocking reading now has to open it.
    vi.mocked(openSync).mockClear();
    listConversations({ dir });
    expect(vi.mocked(openSync).mock.calls.map((c) => String(c[0]))).toEqual([join(dir, 'proj-a', `${ID_A}.jsonl`)]);
  });

  it('finds one conversation the same as the blocking reading, without a blocking read', async () => {
    const dir = projects('find-async');
    const found = await findConversationAsync(ID_B, dir);
    expect(found).toMatchObject({ id: ID_B, cwd: '/srv/big', title: 'Title near the end' });
    expect(await findConversationAsync(ID_C, dir)).toBeNull();
    expect(openSync).not.toHaveBeenCalled();
    expect(readSync).not.toHaveBeenCalled();
    expect(found).toEqual(findConversation(ID_B, projects('find-sync')));
  });

  it('reuses what was read until the transcript changes', async () => {
    const dir = projects('cached');
    await listConversationsAsync({ dir });
    vi.mocked(openSync).mockClear();
    listConversations({ dir });
    expect(openSync).not.toHaveBeenCalled();
  });
});
