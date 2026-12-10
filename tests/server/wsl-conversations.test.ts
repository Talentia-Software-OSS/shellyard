import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocateTimeout, projectsDirOf, uncPath, WslConversations } from '../../src/server/wsl-conversations.js';
import type { Conversation } from '../../src/shared/types.js';
import { FakeClock, useTempHome } from '../helpers.js';

const ID_A = '11111111-2222-3333-4444-555555555555';
const ID_B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const conversation = (id: string, cwd: string, updatedAt = 1): Conversation => ({ id, title: `about ${id.slice(0, 4)}`, cwd, updatedAt });

describe('projectsDirOf', () => {
  it('finds the projects folder above a transcript Claude Code named in Linux', () => {
    expect(projectsDirOf(`/home/u/.claude/projects/-home-u-app/${ID_A}.jsonl`)).toBe('/home/u/.claude/projects');
    // A subagent's transcript sits deeper, in the same projects folder.
    expect(projectsDirOf(`/home/u/.claude/projects/-home-u-app/${ID_A}/subagents/agent-1.jsonl`)).toBe('/home/u/.claude/projects');
    // A config folder of its own (CLAUDE_CONFIG_DIR) inside a folder also called projects.
    expect(projectsDirOf(`/home/u/projects/.cfg/projects/p/${ID_A}.jsonl`)).toBe('/home/u/projects/.cfg/projects');
  });

  it('refuses what is not a Linux transcript path', () => {
    expect(projectsDirOf(`C:\\Users\\u\\.claude\\projects\\p\\${ID_A}.jsonl`)).toBeNull();
    expect(projectsDirOf('home/u/.claude/projects/p/x.jsonl')).toBeNull();
    expect(projectsDirOf('/home/u/.claude/p/x.jsonl')).toBeNull();
    expect(projectsDirOf('/projects/p/x.jsonl')).toBeNull();
    expect(projectsDirOf('/home/u/.claude/projects/p/x\0.jsonl')).toBeNull();
  });
});

describe('uncPath', () => {
  it('turns a Linux folder of a distribution into the path Windows reaches it by', () => {
    expect(uncPath('Ubuntu-22.04', '/home/u/.claude/projects')).toBe('\\\\wsl$\\Ubuntu-22.04\\home\\u\\.claude\\projects');
  });
});

describe('WslConversations', () => {
  const home = useTempHome();
  const file = (): string => join(home.dir(), 'wsl-claude.json');

  /** A store whose distributions and folders are the test's: nothing asks wsl.exe or reads Linux. */
  const store = (o: { running?: string[]; folders?: Record<string, Conversation[]> } = {}) => {
    const asked: string[] = [];
    let runningCalls = 0;
    const clock = new FakeClock();
    const s = new WslConversations({
      file: file(),
      now: clock.now,
      running: async () => {
        runningCalls++;
        return o.running ?? [];
      },
      list: (dir) => {
        asked.push(dir);
        return o.folders?.[dir] ?? [];
      },
      find: (id, dir) => o.folders?.[dir]?.find((c) => c.id.toLowerCase() === id.toLowerCase()) ?? null,
    });
    return { s, asked, clock, runningCalls: () => runningCalls };
  };

  const known = (): unknown => (JSON.parse(readFileSync(file(), 'utf8')) as { known: unknown }).known;

  describe('learn', () => {
    it('saves a folder it failed to save at the next hook, even one it knows already', () => {
      const { s } = store();
      // The temporary file cannot be written: a folder stands in its place.
      mkdirSync(`${file()}.tmp`);
      s.learn('Ubuntu', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      expect(existsSync(file())).toBe(false);
      rmSync(`${file()}.tmp`, { recursive: true });
      s.learn('Ubuntu', `/home/u/.claude/projects/b/${ID_B}.jsonl`);
      expect(known()).toEqual([{ distro: 'Ubuntu', dir: '/home/u/.claude/projects' }]);
    });

    it('remembers a projects folder once per distribution, and keeps it in the file', () => {
      const { s } = store();
      s.learn('Ubuntu', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      s.learn('Ubuntu', `/home/u/.claude/projects/b/${ID_B}.jsonl`);
      // The same distribution named in another case is the same one.
      s.learn('ubuntu', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      s.learn('Debian', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      expect(known()).toEqual([
        { distro: 'Ubuntu', dir: '/home/u/.claude/projects' },
        { distro: 'Debian', dir: '/home/u/.claude/projects' },
      ]);
    });

    it('ignores a bad distribution name or a transcript path that is not a Linux one', () => {
      const { s } = store();
      s.learn('../evil', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      s.learn('bad name', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      s.learn('', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      s.learn('x'.repeat(65), `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      // Made of dots, or starting with one: \\wsl$\.. is not a distribution.
      s.learn('..', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      s.learn('.', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      s.learn('.hidden', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      s.learn('Ubuntu', `C:\\Users\\u\\.claude\\projects\\a\\${ID_A}.jsonl`);
      s.learn('Ubuntu', 'relative/projects/a/x.jsonl');
      expect(existsSync(file())).toBe(false);
    });

    it('is read back by the next instance, which leaves out entries that do not hold up', async () => {
      store().s.learn('Ubuntu', `/home/u/.claude/projects/a/${ID_A}.jsonl`);
      const linux = uncPath('Ubuntu', '/home/u/.claude/projects');
      const next = store({ running: ['Ubuntu'], folders: { [linux]: [conversation(ID_A, '/home/u/a')] } });
      expect((await next.s.list()).map((c) => c.id)).toEqual([ID_A]);

      writeFileSync(
        file(),
        JSON.stringify({
          known: [
            { distro: 'Ubuntu', dir: '/home/u/.claude/projects' },
            { distro: '..\\x', dir: '/home/u/.claude/projects' },
            { distro: '..', dir: '/home/u/.claude/projects' },
            { distro: 'Ubuntu', dir: 'C:\\x\\projects' },
            { distro: 'Ubuntu', dir: '/home/u/.claude' },
            { distro: 7, dir: '/home/u/.claude/projects' },
            null,
          ],
        }),
      );
      const filtered = store({ running: ['Ubuntu'] });
      await filtered.s.list();
      expect(filtered.asked).toEqual([linux]);
    });

    it('starts empty from a missing or broken file', async () => {
      writeFileSync(file(), '{not json');
      const { s, runningCalls } = store({ running: ['Ubuntu'] });
      expect(await s.list()).toEqual([]);
      // With nothing learned, WSL is not even asked what runs.
      expect(runningCalls()).toBe(0);
    });
  });

  describe('list and find', () => {
    it('reads only the running distributions, tagging each conversation with its own', async () => {
      const ubuntu = uncPath('Ubuntu', '/home/u/.claude/projects');
      const debian = uncPath('Debian', '/home/d/.claude/projects');
      const t = store({
        running: ['ubuntu'],
        folders: { [ubuntu]: [conversation(ID_A, '/home/u/app', 5)], [debian]: [conversation(ID_B, '/home/d/x', 9)] },
      });
      t.s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      t.s.learn('Debian', `/home/d/.claude/projects/p/${ID_B}.jsonl`);

      const listed = await t.s.list();
      expect(listed).toEqual([{ ...conversation(ID_A, '/home/u/app', 5), wsl: 'Ubuntu', wslConfigDir: '/home/u/.claude' }]);
      // A stopped distribution is not touched: reading it would start it.
      expect(t.asked).toEqual([ubuntu]);
    });

    it('says which configuration folder holds each conversation, a CLAUDE_CONFIG_DIR of the user’s included', async () => {
      const work = uncPath('Ubuntu', '/home/u/.claude-work/projects');
      const t = store({ running: ['Ubuntu'], folders: { [work]: [conversation(ID_A, '/home/u/app')] } });
      t.s.learn('Ubuntu', `/home/u/.claude-work/projects/p/${ID_A}.jsonl`);
      expect(await t.s.list()).toMatchObject([{ id: ID_A, wsl: 'Ubuntu', wslConfigDir: '/home/u/.claude-work' }]);
      // Found by locate (nothing listed it) the same way.
      const s = new WslConversations({ file: file(), now: new FakeClock().now, running: async () => ['Ubuntu'], find: (id, dir) => (dir === work ? conversation(id, '/home/u/app') : null) });
      expect(await s.locate(ID_B)).toMatchObject({ id: ID_B, wsl: 'Ubuntu', wslConfigDir: '/home/u/.claude-work' });
    });

    it('stops waiting for a share that never answers, and does not read it again while that look is out', async () => {
      const t = store({ running: ['Ubuntu'] });
      t.s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      let finds = 0;
      const s = new WslConversations({ file: file(), now: new FakeClock().now, locateTimeoutMs: 20, running: async () => ['Ubuntu'], find: () => (finds++, new Promise(() => undefined)) });
      // Not answering is told apart from not found: the caller must not take another copy instead.
      await expect(s.locate(ID_B, 'Ubuntu')).rejects.toBeInstanceOf(LocateTimeout);
      await expect(s.locate(ID_B, 'Ubuntu')).rejects.toBeInstanceOf(LocateTimeout);
      expect(finds).toBe(1);
    });

    it('answers null, not a timeout, when the folders were read and the conversation is in none', async () => {
      const t = store({ running: ['Ubuntu'] });
      t.s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      const s = new WslConversations({ file: file(), now: new FakeClock().now, locateTimeoutMs: 1_000, running: async () => ['Ubuntu'], find: async () => null });
      expect(await s.locate(ID_B, 'Ubuntu')).toBeNull();
    });

    it('lists without a folder that does not answer, shows what it showed last, and does not read it again while that read is out', async () => {
      const ubuntu = uncPath('Ubuntu', '/home/u/.claude/projects');
      const debian = uncPath('Debian', '/home/d/.claude/projects');
      const t = store({ running: ['Ubuntu'] });
      t.s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      t.s.learn('Debian', `/home/d/.claude/projects/p/${ID_B}.jsonl`);
      const reads: string[] = [];
      let hang = false;
      const s = new WslConversations({
        file: file(),
        now: new FakeClock().now,
        listTimeoutMs: 20,
        running: async () => ['Ubuntu', 'Debian'],
        list: (dir) => {
          reads.push(dir);
          if (dir === ubuntu && hang) return new Promise<Conversation[]>(() => undefined);
          return dir === ubuntu ? [conversation(ID_A, '/home/u/app')] : [conversation(ID_B, '/home/d/x')];
        },
      });
      expect((await s.list()).map((c) => c.id).sort()).toEqual([ID_A, ID_B].sort());
      hang = true;
      // The share hangs: what it showed last stands in for it, and the other one is not held up.
      expect((await s.list()).map((c) => c.id).sort()).toEqual([ID_A, ID_B].sort());
      expect((await s.list()).map((c) => c.id).sort()).toEqual([ID_A, ID_B].sort());
      // Read once more when it began to hang, then never again while that read is out.
      expect(reads.filter((d) => d === ubuntu)).toHaveLength(2);
      expect(reads.filter((d) => d === debian)).toHaveLength(3);
    });

    it('lists nothing from a folder that never answered at all', async () => {
      const t = store({ running: ['Ubuntu'] });
      t.s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      const s = new WslConversations({ file: file(), now: new FakeClock().now, listTimeoutMs: 20, running: async () => ['Ubuntu'], list: () => new Promise<Conversation[]>(() => undefined) });
      expect(await s.list()).toEqual([]);
    });

    it('asks which distributions run at most every ten seconds', async () => {
      const t = store({ running: ['Ubuntu'] });
      t.s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      await t.s.list();
      await t.s.list();
      expect(t.runningCalls()).toBe(1);
      t.clock.advance(10_001);
      await t.s.list();
      expect(t.runningCalls()).toBe(2);
    });

    it('finds a conversation the list showed, whatever the case of its id, and nothing else', async () => {
      const ubuntu = uncPath('Ubuntu', '/home/u/.claude/projects');
      const t = store({ running: ['Ubuntu'], folders: { [ubuntu]: [conversation(ID_B, '/home/u/app')] } });
      t.s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_B}.jsonl`);
      await t.s.list();
      expect(t.s.find(ID_B.toUpperCase())).toMatchObject({ id: ID_B, cwd: '/home/u/app', wsl: 'Ubuntu' });
      expect(t.s.find(ID_A)).toBeNull();
    });

    it('continues a transcript held by two distributions (one cloned from the other) in the one named', async () => {
      const ubuntu = uncPath('Ubuntu', '/home/u/.claude/projects');
      const clone = uncPath('UbuntuCopy', '/home/u/.claude/projects');
      const t = store({ running: ['Ubuntu', 'UbuntuCopy'], folders: { [ubuntu]: [conversation(ID_A, '/home/u/app')], [clone]: [conversation(ID_A, '/home/u/app')] } });
      t.s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      t.s.learn('UbuntuCopy', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      await t.s.list();
      // The list saw the clone last; the one the user chose is still the one continued.
      expect(await t.s.locate(ID_A, 'Ubuntu')).toMatchObject({ wsl: 'Ubuntu' });
      expect(await t.s.locate(ID_A, 'ubuntucopy')).toMatchObject({ wsl: 'UbuntuCopy' });
      expect(t.s.find(ID_A, 'Ubuntu')).toMatchObject({ wsl: 'Ubuntu' });
      expect(t.s.find(ID_A, 'Debian')).toBeNull();
    });

    it('looks in the folders learned for one no list showed: a page left open across a restart', async () => {
      const ubuntu = uncPath('Ubuntu', '/home/u/.claude/projects');
      const t = store({ running: [], folders: { [ubuntu]: [conversation(ID_B, '/home/u/app')] } });
      t.s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_B}.jsonl`);
      // Reading nothing, find does not know it; locate reads the folders, and find knows it after.
      expect(t.s.find(ID_B)).toBeNull();
      // Nothing runs and no distribution is named: none is started, so it is not found.
      expect(await t.s.locate(ID_B)).toBeNull();
      // Named by the page that listed it: that one distribution is read, started if need be.
      expect(await t.s.locate(ID_B.toUpperCase(), 'ubuntu')).toMatchObject({ id: ID_B, cwd: '/home/u/app', wsl: 'Ubuntu' });
      expect(t.s.find(ID_B)).toMatchObject({ id: ID_B, wsl: 'Ubuntu' });
      expect(await t.s.locate(ID_A)).toBeNull();
    });

    it('starts only the distribution named, and never another stopped one', async () => {
      const ubuntu = uncPath('Ubuntu', '/home/u/.claude/projects');
      const debian = uncPath('Debian', '/home/d/.claude/projects');
      const arch = uncPath('Arch', '/home/a/.claude/projects');
      const looked: string[] = [];
      const s = new WslConversations({
        file: file(),
        now: new FakeClock().now,
        running: async () => ['debian'],
        find: (id, dir) => {
          looked.push(dir);
          return dir === debian && id === ID_B ? conversation(ID_B, '/home/d/x') : dir === ubuntu && id === ID_A ? conversation(ID_A, '/home/u/app') : null;
        },
      });
      s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      s.learn('Debian', `/home/d/.claude/projects/p/${ID_B}.jsonl`);
      s.learn('Arch', `/home/a/.claude/projects/p/${ID_A}.jsonl`);
      // No name: the running ones only.
      expect(await s.locate(ID_B)).toMatchObject({ wsl: 'Debian' });
      expect(looked).toEqual([debian]);
      // Found once, it is not looked for again.
      await s.locate(ID_B);
      expect(looked).toEqual([debian]);
      // Named, stopped: that one first; the stopped Arch is never read.
      expect(await s.locate(ID_A, 'Ubuntu')).toMatchObject({ wsl: 'Ubuntu' });
      expect(looked).toEqual([debian, ubuntu]);
    });

    it('reads the running ones only, for a conversation gone or a distribution never learned', async () => {
      const ubuntu = uncPath('Ubuntu', '/home/u/.claude/projects');
      const debian = uncPath('Debian', '/home/d/.claude/projects');
      const looked: string[] = [];
      const s = new WslConversations({ file: file(), now: new FakeClock().now, running: async () => ['Debian'], find: (_id, dir) => (looked.push(dir), null) });
      s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_A}.jsonl`);
      s.learn('Debian', `/home/d/.claude/projects/p/${ID_B}.jsonl`);
      expect(await s.locate(ID_A, 'Ubuntu')).toBeNull();
      expect(looked).toEqual([ubuntu, debian]);
      looked.length = 0;
      expect(await s.locate(ID_A, 'Gone')).toBeNull();
      expect(await s.locate(ID_A, '..\evil')).toBeNull();
      expect(looked).toEqual([debian, debian]);
    });

    it('reads the folders once for one conversation asked after twice at a time, and not at all for what is no id', async () => {
      const ubuntu = uncPath('Ubuntu', '/home/u/.claude/projects');
      let looked = 0;
      const s = new WslConversations({
        file: file(),
        now: new FakeClock().now,
        running: async () => ['Ubuntu'],
        find: async (id, dir) => {
          looked++;
          return dir === ubuntu && id === ID_B ? conversation(ID_B, '/home/u/app') : null;
        },
      });
      s.learn('Ubuntu', `/home/u/.claude/projects/p/${ID_B}.jsonl`);
      const both = await Promise.all([s.locate(ID_B), s.locate(ID_B.toUpperCase())]);
      expect(both.map((c) => c?.id)).toEqual([ID_B, ID_B]);
      expect(looked).toBe(1);
      expect(await s.locate('../../etc/passwd')).toBeNull();
      expect(looked).toBe(1);
      // One that is nowhere is looked for again when asked again.
      await s.locate(ID_A);
      await s.locate(ID_A);
      expect(looked).toBe(3);
    });
  });
});
