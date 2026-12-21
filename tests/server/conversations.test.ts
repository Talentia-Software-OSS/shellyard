import { mkdirSync, openSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findConversation, findConversationAsync, firstPromptOf, listConversations } from '../../src/server/conversations.js';
import { useTempHome } from '../helpers.js';

// Counts, without changing them, the calls that list a folder or stat a file.
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return { ...real, readdirSync: vi.fn(real.readdirSync), statSync: vi.fn(real.statSync), openSync: vi.fn(real.openSync) };
});

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';

describe('saved Claude Code conversations', () => {
  const home = useTempHome();
  let projects = '';

  /** Writes a transcript the way Claude Code does: one JSON object per line. */
  function transcript(project: string, id: string, lines: unknown[], minutesAgo = 0): string {
    const dir = join(projects, project);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
    const when = new Date(Date.now() - minutesAgo * 60_000);
    utimesSync(file, when, when);
    return file;
  }
  const user = (text: unknown, cwd = 'C:\\work\\app'): unknown => ({ type: 'user', message: { role: 'user', content: text }, cwd, sessionId: 'x' });
  // The records Claude Code writes for a built-in command (a caveat first) and for a custom one.
  const caveat = { ...(user('<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request.</local-command-caveat>') as object), isMeta: true };
  const builtin = (name: string): unknown => user(`<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args></command-args>`);
  const customCommand = (name: string, args = ''): unknown =>
    user(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>${args ? `\n<command-args>${args}</command-args>` : ''}`);
  const expansion = { ...(user([{ type: 'text', text: '# Review the pull request given as argument...' }]) as object), isMeta: true };
  const title = (t: string): unknown => ({ type: 'ai-title', aiTitle: t });

  beforeEach(() => {
    projects = join(home.dir(), 'projects');
    mkdirSync(projects);
  });

  it('lists conversations newest first, with folder, title and time', () => {
    transcript('proj-a', ID_A, [{ type: 'mode' }, user('Fix the export bug'), title('Export bug fix')], 30);
    transcript('proj-b', ID_B, [user('Add a test', '/home/me/lib'), title('Test for parser')], 5);
    const list = listConversations({ dir: projects });
    expect(list.map((c) => [c.id, c.title, c.cwd])).toEqual([
      [ID_B, 'Test for parser', '/home/me/lib'],
      [ID_A, 'Export bug fix', 'C:\\work\\app'],
    ]);
    expect(list[0]!.updatedAt).toBeGreaterThan(list[1]!.updatedAt);
  });

  it('falls back to the first thing the user wrote when there is no title yet', () => {
    transcript('p', ID_A, [user('Refactor the payroll module so that it no longer depends on the legacy calendar and reads much better')]);
    const [c] = listConversations({ dir: projects });
    expect(c!.title.startsWith('Refactor the payroll module')).toBe(true);
    expect(c!.title.length).toBeLessThanOrEqual(80);
  });

  it('reads a prompt given as a list of parts, and uses the latest title', () => {
    transcript('p', ID_A, [user([{ type: 'image' }, { type: 'text', text: 'What is in this picture?' }]), title('First title'), title('Better title')]);
    expect(listConversations({ dir: projects })[0]!.title).toBe('Better title');
    transcript('p', ID_B, [user([{ type: 'text', text: 'Parts only' }])]);
    expect(listConversations({ dir: projects }).find((c) => c.id === ID_B)!.title).toBe('Parts only');
  });

  describe('the first prompt of a conversation', () => {
    it('is the first thing the user wrote, not a command record (/clear), a meta record, a side chain or a tool result', () => {
      transcript('p', ID_A, [
        { type: 'custom-title', customTitle: 'old', sessionId: 'x' },
        caveat,
        builtin('clear'),
        user('<local-command-stdout></local-command-stdout>'),
        { ...(user('caveat') as object), isMeta: true },
        { ...(user('by a subagent') as object), isSidechain: true },
        user([{ type: 'tool_result', content: 'x' }]),
        user('  fix the export  '),
        user('second'),
      ]);
      expect(firstPromptOf(ID_A, projects)).toBe('fix the export');
    });

    it('is null when there is none yet, or no transcript, or the id is not one', () => {
      transcript('p', ID_A, [caveat, builtin('clear')]);
      expect(firstPromptOf(ID_A, projects)).toBeNull();
      expect(firstPromptOf(ID_B, projects)).toBeNull();
      expect(firstPromptOf('../../etc/passwd', projects)).toBeNull();
      expect(firstPromptOf(ID_A, join(projects, 'nowhere'))).toBeNull();
    });

    it('is found in any project folder', () => {
      transcript('other', ID_B, [user('there')]);
      expect(firstPromptOf(ID_B.toUpperCase(), projects)).toBe('there');
    });

    it('is a custom slash command or skill as typed, with its arguments, and never a built-in one', () => {
      transcript('p', ID_A, [caveat, builtin('model'), user('<local-command-stdout>Set model</local-command-stdout>'), customCommand('code-review', '48'), expansion, user('and then')]);
      expect(firstPromptOf(ID_A, projects)).toBe('/code-review 48');
      transcript('p', ID_B, [customCommand('hcm-devkit:retro'), expansion]);
      expect(firstPromptOf(ID_B, projects)).toBe('/hcm-devkit:retro');
      transcript('p', ID_C, [caveat, builtin('clear'), caveat, builtin('rename'), user('first real')]);
      expect(firstPromptOf(ID_C, projects)).toBe('first real');
    });

    it('is never a built-in command, whatever the records around it: no caveat, a meta record between, an unknown command-name-first record', () => {
      transcript('p', ID_A, [builtin('clear'), user('fix the export')]);
      expect(firstPromptOf(ID_A, projects)).toBe('fix the export');
      transcript('p', ID_B, [builtin('clear')]);
      expect(firstPromptOf(ID_B, projects)).toBeNull();
      transcript('p', ID_C, [caveat, { ...(user('some other meta record') as object), isMeta: true }, builtin('clear'), user('real prompt')]);
      expect(firstPromptOf(ID_C, projects)).toBe('real prompt');
      // Not the custom shape (it starts with command-name), nor a name known: dropped.
      const ID_D = '44444444-4444-4444-8444-444444444444';
      const ID_E = '55555555-5555-4555-8555-555555555555';
      transcript('p', ID_D, [builtin('somethingnew'), user('after it')]);
      expect(firstPromptOf(ID_D, projects)).toBe('after it');
      // Starts like a custom command but is a built-in by name.
      transcript('p', ID_E, [customCommand('compact'), expansion, user('later')]);
      expect(firstPromptOf(ID_E, projects)).toBe('later');
    });

    it('is not a shell command typed with ! (bash-input and its output) nor a background task notification: the next real prompt is', () => {
      transcript('p', ID_A, [user('<bash-input>git status</bash-input>'), user('<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>'), user('fix the export')]);
      transcript('p', ID_B, [user('<task-notification>\n<task-id>x</task-id>\n</task-notification>'), user('add tests')]);
      expect(firstPromptOf(ID_A, projects)).toBe('fix the export');
      expect(firstPromptOf(ID_B, projects)).toBe('add tests');
      const list = listConversations({ dir: projects });
      expect(list.find((c) => c.id === ID_A)!.title).toBe('fix the export');
      expect(list.find((c) => c.id === ID_B)!.title).toBe('add tests');
    });

    it('skips a system reminder, a bash-stderr record and a harness tag with an attribute', () => {
      transcript('p', ID_A, [user('<system-reminder>be brief</system-reminder>'), user('one')]);
      transcript('p', ID_B, [user('<bash-stderr>boom</bash-stderr>'), user('two')]);
      transcript('p', ID_C, [user('<task-notification id="1">x</task-notification>'), user('three')]);
      expect([ID_A, ID_B, ID_C].map((id) => firstPromptOf(id, projects))).toEqual(['one', 'two', 'three']);
      const list = listConversations({ dir: projects });
      expect([ID_A, ID_B, ID_C].map((id) => list.find((c) => c.id === id)!.title)).toEqual(['one', 'two', 'three']);
    });

    it('tells a custom title from the others in the conversation', () => {
      transcript('p', ID_A, [user('first'), { type: 'custom-title', customTitle: 'Payroll · x', sessionId: 'x' }]);
      transcript('p', ID_B, [user('second'), title('AI made')]);
      transcript('p', ID_C, [user('third')]);
      const list = listConversations({ dir: projects });
      expect(list.find((c) => c.id === ID_A)).toMatchObject({ title: 'Payroll · x', customTitle: 'Payroll · x' });
      expect(list.find((c) => c.id === ID_B)!.customTitle).toBeUndefined();
      expect(list.find((c) => c.id === ID_C)!.customTitle).toBeUndefined();
      expect(findConversation(ID_A, projects)!.customTitle).toBe('Payroll · x');
    });

    it('is a prompt that starts with a tag the harness does not write (pasted HTML)', () => {
      transcript('p', ID_A, [user('<div>hello</div>'), user('second')]);
      expect(firstPromptOf(ID_A, projects)).toBe('<div>hello</div>');
      expect(listConversations({ dir: projects })[0]!.title).toBe('<div>hello</div>');
    });

    it('shows a conversation that only ran a custom command as typed (/name args), and one that only ran a built-in as before', () => {
      transcript('p', ID_A, [customCommand('review', 'foo'), expansion]);
      transcript('p', ID_B, [builtin('clear')]);
      const list = listConversations({ dir: projects });
      expect(list.find((c) => c.id === ID_A)!.title).toBe('/review foo');
      expect(findConversation(ID_A, projects)!.title).toBe('/review foo');
      expect(list.find((c) => c.id === ID_B)!.title.startsWith('<command-name>/clear</command-name>')).toBe(true);
      expect(findConversation(ID_B, projects)!.title.startsWith('<command-name>/clear</command-name>')).toBe(true);
    });

    it('lists a conversation that ran a shell command and then a custom command as that command, like firstPromptOf', () => {
      transcript('p', ID_A, [user('<bash-input>git status</bash-input>'), customCommand('review', '48'), expansion]);
      expect(firstPromptOf(ID_A, projects)).toBe('/review 48');
      expect(listConversations({ dir: projects })[0]!.title).toBe('/review 48');
    });

    it('is not a custom command run by a subagent (a side chain)', () => {
      transcript('p', ID_A, [{ ...(customCommand('code-review', '48') as object), isSidechain: true }]);
      expect(firstPromptOf(ID_A, projects)).toBeNull();
    });

    it('is found without listing or reading the other transcripts', () => {
      for (let i = 0; i < 30; i++) transcript(`proj-${i}`, `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`, [user(`other ${i}`)]);
      transcript('proj-last', ID_B, [user('the right one')]);
      vi.mocked(statSync).mockClear();
      vi.mocked(readdirSync).mockClear();
      vi.mocked(openSync).mockClear();
      expect(firstPromptOf(ID_B, projects)).toBe('the right one');
      // Only the projects folder is listed: no project folder, and no transcript stat-ed.
      expect(statSync).not.toHaveBeenCalled();
      expect(vi.mocked(readdirSync).mock.calls.map(([p]) => String(p))).toEqual([projects]);
      // Files are only tried by the name of the conversation: no other transcript is opened.
      const opened = vi.mocked(openSync).mock.calls.map(([p]) => String(p));
      expect(opened.length).toBeGreaterThan(0);
      expect(opened.every((p) => p.endsWith(`${ID_B}.jsonl`))).toBe(true);
    });
  });

  const custom = (t: string): unknown => ({ type: 'custom-title', customTitle: t, sessionId: 'x' });

  it('shows the title the user or a hook gave (custom-title) in place of the one Claude Code made', () => {
    transcript('p', ID_A, [user('x'), custom('Payroll · fix the export')]);
    expect(listConversations({ dir: projects })[0]!.title).toBe('Payroll · fix the export');
  });

  it('prefers a custom title to an ai-title, even when the ai-title comes later', () => {
    transcript('p', ID_A, [user('x'), custom('Chosen'), title('Made by Claude'), custom('Chosen again'), title('Made later')]);
    expect(listConversations({ dir: projects })[0]!.title).toBe('Chosen again');
    transcript('p', ID_B, [user('y'), title('Made by Claude'), custom('Chosen')]);
    expect(listConversations({ dir: projects }).find((c) => c.id === ID_B)!.title).toBe('Chosen');
  });

  it('prefers a custom title found only in the head of a large transcript to an ai-title found only in its tail', () => {
    const filler = user('z'.repeat(1000));
    const lines: unknown[] = [user('first'), custom('Chosen in the head')];
    // Larger than the head read and the tail read together, so that the two share no line.
    for (let i = 0; i < 700; i++) lines.push(filler);
    lines.push(title('Made in the tail'));
    transcript('p', ID_A, lines);
    expect(listConversations({ dir: projects })[0]!.title).toBe('Chosen in the head');
  });

  it('decodes a custom title, and falls back to the ai-title, then to the prompt', () => {
    transcript('p', ID_A, [user('x'), custom('Old'), custom('Say "hi" \\ — ok')]);
    expect(listConversations({ dir: projects })[0]!.title).toBe('Say "hi" \\ — ok');
    transcript('p', ID_B, [user('first words'), title('AI one')]);
    transcript('p', ID_C, [user('only the prompt')]);
    const byId = Object.fromEntries(listConversations({ dir: projects }).map((c) => [c.id, c.title]));
    expect(byId[ID_B]).toBe('AI one');
    expect(byId[ID_C]).toBe('only the prompt');
  });

  it('decodes escaped characters in a title', () => {
    transcript('p', ID_A, [user('x'), title('Fix "quotes" \\ and — dashes')]);
    expect(listConversations({ dir: projects })[0]!.title).toBe('Fix "quotes" \\ and — dashes');
  });

  it('leaves out sessions in which nothing was asked, since there is nothing to resume', () => {
    transcript('p', ID_A, [{ type: 'mode' }, { type: 'attachment', cwd: 'C:\\x' }]);
    expect(listConversations({ dir: projects })).toEqual([]);
  });

  it('lists, and finds, a conversation whose only input was a custom slash command, as before', async () => {
    transcript('p', ID_A, [user('<command-name>/review</command-name>\n<command-args>foo</command-args>'), { ...(user('Review foo carefully') as object), isMeta: true }]);
    expect(listConversations({ dir: projects }).map((c) => c.id)).toEqual([ID_A]);
    expect(findConversation(ID_A, projects)).toMatchObject({ id: ID_A, cwd: 'C:\\work\\app' });
    expect(await findConversationAsync(ID_A, projects)).toMatchObject({ id: ID_A, cwd: 'C:\\work\\app' });
  });

  it('prefers a real prompt after /clear to the command records before it', () => {
    transcript('p', ID_A, [user('<command-name>/clear</command-name>'), user('fix the export')]);
    expect(listConversations({ dir: projects })[0]!.title).toBe('fix the export');
  });

  it('ignores files that are not conversations, sub-folders, and lines it cannot read', () => {
    transcript('p', ID_A, ['{ broken json', user('Still readable'), '']);
    transcript('p', 'notes', [user('not a uuid name')]);
    mkdirSync(join(projects, 'p', ID_B));
    writeFileSync(join(projects, 'p', 'readme.txt'), 'hello');
    writeFileSync(join(projects, 'stray.jsonl'), '{}');
    expect(listConversations({ dir: projects }).map((c) => c.id)).toEqual([ID_A]);
  });

  it('finds the title and the folder in a very large transcript without reading all of it', () => {
    const filler = { type: 'api-request-blob', blob: 'x'.repeat(200_000) };
    transcript('p', ID_A, [user('Big one', 'C:\\big'), ...Array.from({ length: 30 }, () => filler), title('Title near the end'), filler]);
    const started = Date.now();
    const [c] = listConversations({ dir: projects });
    expect(c).toMatchObject({ title: 'Title near the end', cwd: 'C:\\big' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('returns at most the number asked for', () => {
    transcript('p', ID_A, [user('a')], 3);
    transcript('p', ID_B, [user('b')], 2);
    transcript('p', ID_C, [user('c')], 1);
    expect(listConversations({ dir: projects, limit: 2 }).map((c) => c.id)).toEqual([ID_C, ID_B]);
  });

  it('is empty when Claude Code has never run here', () => {
    expect(listConversations({ dir: join(home.dir(), 'no-such-folder') })).toEqual([]);
  });

  describe('findConversation', () => {
    it('finds one by id in any project', () => {
      transcript('proj-a', ID_A, [user('a')]);
      transcript('proj-b', ID_B, [user('b', '/srv/b'), title('B')]);
      expect(findConversation(ID_B, projects)).toMatchObject({ id: ID_B, cwd: '/srv/b', title: 'B' });
    });
    it('returns null for an unknown id, and for anything that is not an id', () => {
      transcript('p', ID_A, [user('a')]);
      expect(findConversation(ID_C, projects)).toBeNull();
      expect(findConversation('../../etc/passwd', projects)).toBeNull();
      expect(findConversation('', projects)).toBeNull();
    });
    it('returns null for a session in which nothing was asked', () => {
      transcript('p', ID_A, [{ type: 'mode' }]);
      expect(findConversation(ID_A, projects)).toBeNull();
    });
    it('finds the same without blocking, whatever the case of the id', async () => {
      const upper = 'AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA';
      transcript('proj-a', ID_A, [user('a')]);
      transcript('proj-b', upper, [user('b', '/srv/b'), title('B')]);
      transcript('proj-c', ID_C, [{ type: 'mode' }]);
      writeFileSync(join(projects, 'a-file'), '');
      expect(await findConversationAsync(upper.toLowerCase(), projects)).toMatchObject({ id: upper, cwd: '/srv/b', title: 'B' });
      expect(await findConversationAsync(ID_A, projects)).toEqual(findConversation(ID_A, projects));
      expect(await findConversationAsync(ID_B, projects)).toBeNull();
      expect(await findConversationAsync(ID_C, projects)).toBeNull();
      expect(await findConversationAsync('../../etc/passwd', projects)).toBeNull();
      expect(await findConversationAsync(ID_A, join(projects, 'nowhere'))).toBeNull();
    });
  });
});
