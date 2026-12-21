import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Claude Code keeps every conversation as a transcript on disk: one file per conversation,
// one JSON object per line, under <config dir>/projects/<project>/<conversation id>.jsonl.
// That is what lets a conversation be continued in a new process with `claude --resume`.
// The transcript format is not a documented contract, so this reads it defensively: only
// the few fields it needs, skipping anything it does not understand.

export interface Conversation {
  id: string;
  /** The folder the conversation was held in. */
  cwd: string;
  title: string;
  /** Set when the title is a custom one (given by the user or a hook), not an AI-made title or the first prompt: the title as written, uncut (`title` is cut for the list). */
  customTitle?: string;
  /** When the transcript was last written, in milliseconds. */
  updatedAt: number;
}

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Transcripts can run to many megabytes; the folder and first prompt are near the start. */
const HEAD_BYTES = 256 * 1024;
/** The title is written after the first answer and may be rewritten later: look at the end too. */
const TAIL_BYTES = 256 * 1024;
const MAX_TITLE = 80;
const DEFAULT_LIMIT = 40;

export function claudeProjectsDir(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
}

function readSlice(file: string, start: number, length: number): string {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** The same read without blocking, for a share that may be slow or stop answering (WSL's). */
async function readSliceAsync(file: string, start: number, length: number): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

function promptText(content: unknown): string | null {
  if (typeof content === 'string') return content.trim() || null;
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
      const text = (part as { text?: unknown }).text;
      if (typeof text === 'string' && text.trim()) return text.trim();
    }
  }
  return null;
}

function shorten(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_TITLE ? `${oneLine.slice(0, MAX_TITLE - 1)}…` : oneLine;
}

/**
 * The last record of a kind of title in raw text that may start or end mid-line. The patterns rely
 * on `"type"` being written before the title's own key, as Claude Code does.
 */
const lastCustomTitle = (text: string): string | null => lastRecord(text, /"type":"custom-title","customTitle":"((?:[^"\\]|\\.)*)"/g);
const lastAiTitle = (text: string): string | null => lastRecord(text, /"type":"ai-title","aiTitle":"((?:[^"\\]|\\.)*)"/g);

function lastRecord(text: string, pattern: RegExp): string | null {
  let found: string | null = null;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) found = m[1]!;
  if (found === null) return null;
  try {
    return JSON.parse(`"${found}"`) as string;
  } catch {
    return null;
  }
}

type Described = Omit<Conversation, 'id' | 'updatedAt'> | null;

/** What was read of each transcript, kept until it changes; shared by the blocking and the waiting reads. */
const cache = new Map<string, { mtimeMs: number; size: number; value: Described }>();

/** What is known of a transcript as it is now, or undefined if it has to be read. */
function cachedDescription(file: string, mtimeMs: number, size: number): Described | undefined {
  const cached = cache.get(file);
  return cached && cached.mtimeMs === mtimeMs && cached.size === size ? cached.value : undefined;
}

/** Where the tail of a transcript starts, or null when the head already holds all of it. */
function tailStart(size: number): number | null {
  return size > HEAD_BYTES ? Math.max(HEAD_BYTES, size - TAIL_BYTES) : null;
}

/** Reads what is needed of one transcript. Null if nothing was ever asked in it. */
function describe(file: string, mtimeMs: number, size: number): Described {
  const known = cachedDescription(file, mtimeMs, size);
  if (known !== undefined) return known;
  const head = readSlice(file, 0, Math.min(size, HEAD_BYTES));
  const found = headFields(head);
  let value: Described = null;
  if (found) {
    const start = tailStart(size);
    value = described(found, head, start === null ? '' : readSlice(file, start, TAIL_BYTES));
  }
  cache.set(file, { mtimeMs, size, value });
  return value;
}

/**
 * The same as describe, with the file read without blocking: over the share of WSL a read can
 * take long or never end, and a blocking one would hold up every terminal meanwhile.
 */
async function describeAsync(file: string, mtimeMs: number, size: number): Promise<Described> {
  const known = cachedDescription(file, mtimeMs, size);
  if (known !== undefined) return known;
  const head = await readSliceAsync(file, 0, Math.min(size, HEAD_BYTES));
  const found = headFields(head);
  let value: Described = null;
  if (found) {
    const start = tailStart(size);
    value = described(found, head, start === null ? '' : await readSliceAsync(file, start, TAIL_BYTES));
  }
  cache.set(file, { mtimeMs, size, value });
  return value;
}

/**
 * The title the user or a hook gave (custom-title), else the one Claude Code made (ai-title),
 * else the first prompt; a custom title wins even when an ai-title comes later in the file.
 * Each is looked for at the end first.
 */
function described(found: { cwd: string; prompt: string }, head: string, tail: string): Described {
  const custom = lastCustomTitle(tail) ?? lastCustomTitle(head);
  const title = custom ?? lastAiTitle(tail) ?? lastAiTitle(head) ?? found.prompt;
  return { cwd: found.cwd, title: shorten(title), ...(custom !== null ? { customTitle: custom } : {}) };
}

/**
 * What Claude Code writes as a user record without the user having typed it: a slash command
 * (`<command-name>/clear</command-name>`, its `<command-message>`) and the output of one, a shell
 * command typed with `!` and its output, a background task's notification, a system reminder.
 * An explicit list, not any tag: a prompt may start with pasted XML or HTML.
 */
function isHarnessRecord(text: string): boolean {
  return /^<(command-name|command-message|local-command-[a-z]+|bash-input|bash-stdout|bash-stderr|task-notification|system-reminder)[ >]/.test(text);
}

/** Commands Claude Code runs itself: whatever their record looks like, they are never a prompt. */
const BUILTIN_COMMANDS = new Set([
  ...['clear', 'compact', 'model', 'rename', 'resume', 'config', 'login', 'logout', 'exit', 'help', 'cost', 'status', 'memory'],
  ...['permissions', 'mcp', 'plugin', 'agents', 'hooks', 'context', 'add-dir', 'doctor', 'theme', 'export'],
]);

/**
 * A custom slash command or skill as typed (`/code-review 48`), from its record, or null. In the
 * records seen (Claude Code 2.1.348, not a guaranteed format) a custom one starts with its
 * `<command-message>`, while a built-in one starts with `<command-name>` and comes after a
 * local-command caveat (checked by the caller): all of that has to hold, and the name must not be
 * a built-in's, so that a change of the format drops a command and never makes `/clear` a prompt.
 */
function commandLine(text: string): string | null {
  if (!text.startsWith('<command-message>')) return null;
  const name = /<command-name>\s*(\/[^<\s]+)\s*<\/command-name>/.exec(text)?.[1];
  if (!name || BUILTIN_COMMANDS.has(name.slice(1))) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}

/**
 * The first prompt of a transcript's head: not a meta record, a built-in command, a side chain or a
 * tool result. A custom slash command counts, as typed.
 */
function firstPromptIn(head: string): string | null {
  let afterCaveat = false;
  for (const line of head.split('\n')) {
    if (!line.startsWith('{')) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const prompt = userPrompt(entry);
    if (prompt !== null) return prompt;
    const text = entry.type === 'user' && entry.isSidechain !== true ? promptText((entry.message as { content?: unknown } | undefined)?.content) : null;
    if (text === null) continue;
    if (entry.isMeta !== true && !afterCaveat) {
      const command = commandLine(text);
      if (command !== null) return command;
    }
    afterCaveat = text.startsWith('<local-command-caveat>');
  }
  return null;
}

function userPrompt(entry: Record<string, unknown>): string | null {
  if (entry.type !== 'user' || entry.isSidechain === true || entry.isMeta === true) return null;
  const text = promptText((entry.message as { content?: unknown } | undefined)?.content);
  return text !== null && !isHarnessRecord(text) ? text : null;
}

/**
 * The first prompt of a conversation, found by its id under the projects folder (never by a path
 * given by someone else), or null: no such transcript, no id, or nothing typed in it yet.
 */
export function firstPromptOf(id: string, dir: string = claudeProjectsDir()): string | null {
  if (!ID_PATTERN.test(id)) return null;
  // Runs at a hook: the file is looked for by name, one folder after the other, without listing or
  // stat-ing the other transcripts. The lookup is by the lowercase id, so it is case-sensitive
  // outside Windows (Claude Code names transcripts in lowercase).
  let projects: string[];
  try {
    projects = readdirSync(dir);
  } catch {
    return null; // Claude Code has never run here
  }
  for (const project of projects) {
    let head: string;
    try {
      head = readSlice(join(dir, project, `${id.toLowerCase()}.jsonl`), 0, HEAD_BYTES);
    } catch {
      continue; // not in this folder (or not a file, or a folder that cannot be read)
    }
    return firstPromptIn(head);
  }
  return null;
}

/** The folder and the first prompt, from the start of a transcript; null if either is missing. */
function headFields(head: string): { cwd: string; prompt: string } | null {
  let cwd: string | null = null;
  let prompt: string | null = null;
  // What the list showed before commands were skipped: the first user record with text, whatever
  // it is. Only for a conversation with no real prompt (one made only of harness records: a custom
  // slash command, a shell command typed with !, a task notification).
  let first: string | null = null;
  // The first custom slash command, as typed, found the way firstPromptIn does: a conversation that
  // ran `! git status` and then `/review 48` is listed as the latter, not as the shell command.
  let command: string | null = null;
  let afterCaveat = false;
  for (const line of head.split('\n')) {
    if (cwd !== null && prompt !== null) break;
    if (!line.startsWith('{')) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // a damaged line, or the last one cut by the read limit
    }
    if (cwd === null && typeof entry.cwd === 'string' && entry.cwd) cwd = entry.cwd;
    if (prompt === null) prompt = userPrompt(entry);
    if (entry.type === 'user' && entry.isSidechain !== true) {
      const text = promptText((entry.message as { content?: unknown } | undefined)?.content);
      first ??= text;
      if (text !== null) {
        if (command === null && entry.isMeta !== true && !afterCaveat) command = commandLine(text);
        afterCaveat = text.startsWith('<local-command-caveat>');
      }
    }
  }
  prompt ??= command ?? first;
  return prompt !== null && cwd !== null ? { cwd, prompt } : null;
}

export interface TranscriptFile {
  /** The conversation id, which is the file's name. */
  id: string;
  file: string;
  mtimeMs: number;
  size: number;
}
type Found = TranscriptFile;

/** Every conversation transcript under Claude Code's projects folder. */
export function listTranscriptFiles(dir: string = claudeProjectsDir()): TranscriptFile[] {
  return transcripts(dir);
}

/** The same listing without blocking: used by the background reading of costs. */
export async function listTranscriptFilesAsync(dir: string = claudeProjectsDir()): Promise<TranscriptFile[]> {
  const found: TranscriptFile[] = [];
  let projects: string[];
  try {
    projects = await readdir(dir);
  } catch {
    return found;
  }
  for (const project of projects) {
    let names: string[];
    try {
      names = await readdir(join(dir, project));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -'.jsonl'.length);
      if (!ID_PATTERN.test(id)) continue;
      const file = join(dir, project, name);
      try {
        const s = await stat(file);
        if (s.isFile()) found.push({ id, file, mtimeMs: s.mtimeMs, size: s.size });
      } catch {
        // gone between listing and reading
      }
    }
  }
  return found;
}

function transcripts(dir: string): Found[] {
  const found: Found[] = [];
  let projects: string[];
  try {
    projects = readdirSync(dir);
  } catch {
    return found; // Claude Code has never run here
  }
  for (const project of projects) {
    let names: string[];
    try {
      names = readdirSync(join(dir, project));
    } catch {
      continue; // a file, or a folder that cannot be read
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -'.jsonl'.length);
      if (!ID_PATTERN.test(id)) continue;
      const file = join(dir, project, name);
      try {
        const s = statSync(file);
        if (s.isFile()) found.push({ id, file, mtimeMs: s.mtimeMs, size: s.size });
      } catch {
        // gone between listing and reading
      }
    }
  }
  return found;
}

function toConversation(t: Found): Conversation | null {
  try {
    const d = describe(t.file, t.mtimeMs, t.size);
    return d ? { id: t.id, cwd: d.cwd, title: d.title, ...(d.customTitle ? { customTitle: d.customTitle } : {}), updatedAt: t.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** The newest of some transcripts as conversations, newest first; only those are opened. */
function newest(all: Found[], limit: number = DEFAULT_LIMIT): Conversation[] {
  all.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out: Conversation[] = [];
  for (const t of all) {
    if (out.length >= limit) break;
    const c = toConversation(t);
    if (c) out.push(c);
  }
  return out;
}

async function toConversationAsync(t: Found): Promise<Conversation | null> {
  try {
    const d = await describeAsync(t.file, t.mtimeMs, t.size);
    return d ? { id: t.id, cwd: d.cwd, title: d.title, ...(d.customTitle ? { customTitle: d.customTitle } : {}), updatedAt: t.mtimeMs } : null;
  } catch {
    return null;
  }
}

/**
 * The same as newest, without blocking. The transcripts are opened one after the other, newest
 * first, and no more once the limit is reached: a slow share is not asked for all at once.
 */
async function newestAsync(all: Found[], limit: number = DEFAULT_LIMIT): Promise<Conversation[]> {
  all.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out: Conversation[] = [];
  for (const t of all) {
    if (out.length >= limit) break;
    const c = await toConversationAsync(t);
    if (c) out.push(c);
  }
  return out;
}

/** The most recently used conversations, newest first. */
export function listConversations(opts: { dir?: string; limit?: number } = {}): Conversation[] {
  return newest(transcripts(opts.dir ?? claudeProjectsDir()), opts.limit);
}

/**
 * The same as listConversations, with the folder walked and the transcripts read without blocking:
 * for folders that may be slow to read, as those of WSL (over its network share). Only the newest
 * transcripts are opened, and what they say is kept until they change.
 */
export async function listConversationsAsync(opts: { dir: string; limit?: number }): Promise<Conversation[]> {
  return newestAsync(await listTranscriptFilesAsync(opts.dir), opts.limit);
}

/** Whether a text has the form of a conversation's id. */
export function isConversationId(id: string): boolean {
  return ID_PATTERN.test(id);
}

/**
 * The same as findConversation, without blocking, for a folder that may be slow to read (see
 * listConversationsAsync). Only the names are read, and the one transcript found: asking after
 * every file costs about a millisecond each over the share of WSL.
 */
export async function findConversationAsync(id: string, dir: string): Promise<Conversation | null> {
  if (!ID_PATTERN.test(id)) return null;
  const wanted = `${id}.jsonl`.toLowerCase();
  let projects: string[];
  try {
    projects = await readdir(dir);
  } catch {
    return null;
  }
  for (const project of projects) {
    try {
      const name = (await readdir(join(dir, project))).find((n) => n.toLowerCase() === wanted);
      if (!name) continue;
      const file = join(dir, project, name);
      const s = await stat(file);
      if (s.isFile()) return await toConversationAsync({ id: name.slice(0, -'.jsonl'.length), file, mtimeMs: s.mtimeMs, size: s.size });
    } catch {
      // a file, a folder that cannot be read, or a transcript gone since it was listed
    }
  }
  return null;
}

/** How many conversations a list holds at most. */
export const CONVERSATIONS_SHOWN = DEFAULT_LIMIT;

/** One conversation by its id, or null if there is no such transcript to resume. */
export function findConversation(id: string, dir: string = claudeProjectsDir()): Conversation | null {
  if (!ID_PATTERN.test(id)) return null;
  const t = transcripts(dir).find((x) => x.id.toLowerCase() === id.toLowerCase());
  return t ? toConversation(t) : null;
}
