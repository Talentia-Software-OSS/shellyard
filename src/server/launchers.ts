import type { EmbeddedImage, LaunchersDocument, LaunchersImportMode, LaunchersImportResult, Profile } from '../shared/types.js';
import { MAX_IMAGE_BYTES, readImage, saveImage } from './backgrounds.js';
import { toProfile, type Config } from './config.js';
import { applyOrder } from './order.js';

// The launchers the user saved, written to one file and read back on another machine. Only the
// saved launchers go in it (the built-in ones are found again by the other machine itself), with
// the background images they use, since an image name alone means nothing elsewhere. The
// environment of a launcher stays on its machine: it is where keys and tokens are kept, and a
// file passed around must not carry them; an import takes none from a file either. A file to
// import comes from anywhere, so it is read with the same rules as config.json and nothing in it
// is taken as it is: the images are stored under new names, as an upload would be.
// Commands, arguments and folders are exported as written: a key or token put in the arguments
// rather than the environment travels with the file (the export says so).

/** The images of one file together; past this, the remaining launchers are exported without theirs. */
export const MAX_EXPORT_IMAGE_BYTES = 24 * 1024 * 1024;
/** The body of an import: the images in base64 (a third larger) and the launchers beside them. */
export const MAX_IMPORT_BYTES = Math.ceil((MAX_EXPORT_IMAGE_BYTES * 4) / 3) + 2 * 1024 * 1024;
const MAX_LAUNCHERS = 500;
const MAX_ID = 200;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Raised for a file that is not a launchers file ShellYard can read; the message is for the user. */
export class LaunchersFileError extends Error {}

/** The saved launchers as a file. `shownOrder` is the order of all launchers on the page. */
export function exportLaunchers(config: Config, shownOrder: string[], now = new Date()): LaunchersDocument {
  const launchers = config.profiles.map((p) => ({ ...p, env: {} }));
  const saved = new Set(launchers.map((p) => p.id));
  const images: Record<string, EmbeddedImage> = {};
  let total = 0;
  for (const p of launchers) {
    const name = p.background?.image;
    if (!name || images[name]) continue;
    const image = readImage(name);
    if (!image || total + image.bytes.length > MAX_EXPORT_IMAGE_BYTES) continue;
    total += image.bytes.length;
    images[name] = { type: image.type, data: image.bytes.toString('base64') };
  }
  return {
    app: 'shellyard',
    kind: 'launchers',
    version: 1,
    exportedAt: now.toISOString(),
    launchers,
    order: shownOrder.filter((id) => saved.has(id)),
    images,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The launchers of a file to import, checked as config.json is; a launcher needs an id and a name. */
function readDocument(doc: unknown): { launchers: Profile[]; order: string[]; images: Record<string, unknown>; invalid: number } {
  if (!isRecord(doc) || doc.app !== 'shellyard' || doc.kind !== 'launchers') throw new LaunchersFileError('This is not a ShellYard launchers file.');
  if (typeof doc.version === 'number' && doc.version > 1) throw new LaunchersFileError('This launchers file was made by a newer ShellYard. Update ShellYard, then import it again.');
  if (doc.version !== 1) throw new LaunchersFileError('This is not a ShellYard launchers file.');
  if (!Array.isArray(doc.launchers)) throw new LaunchersFileError('The file has no list of launchers.');
  if (doc.launchers.length > MAX_LAUNCHERS) throw new LaunchersFileError(`A launchers file holds at most ${MAX_LAUNCHERS} launchers.`);
  const launchers: Profile[] = [];
  let invalid = 0;
  for (const entry of doc.launchers) {
    const p = toProfile(entry);
    // Ids identify launchers everywhere: of two entries with the same id, the first is taken.
    if (!p || !p.id || p.id.length > MAX_ID || !p.name.trim() || !p.command.trim() || launchers.some((l) => l.id === p.id)) {
      invalid++;
      continue;
    }
    // No environment is taken from a file, whoever wrote one into it.
    launchers.push({ ...p, name: p.name.trim().slice(0, 80), env: {} });
  }
  const order = Array.isArray(doc.order) ? doc.order.filter((x): x is string => typeof x === 'string') : [];
  return { launchers, order, images: isRecord(doc.images) ? doc.images : {}, invalid };
}

/** The bytes of an embedded image, or null if it is not one of a size ShellYard takes. */
function embeddedBytes(v: unknown): Buffer | null {
  if (!isRecord(v) || typeof v.data !== 'string') return null;
  // Checked before decoding, which would otherwise skip what is not base64 without a word.
  if (v.data.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4 || !BASE64.test(v.data)) return null;
  const bytes = Buffer.from(v.data, 'base64');
  return bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES ? bytes : null;
}

/**
 * Whether two launchers start the same program in the same way: the same kind, command,
 * arguments and folder. What else differs (name, colour, model, background, font) changes how a
 * launcher looks, not what it runs.
 */
export function runsTheSame(a: Pick<Profile, 'kind' | 'command' | 'args' | 'cwd'>, b: Pick<Profile, 'kind' | 'command' | 'args' | 'cwd'>): boolean {
  return a.kind === b.kind && a.command === b.command && a.cwd === b.cwd && a.args.length === b.args.length && a.args.every((x, i) => x === b.args[i]);
}

/**
 * Adds the launchers of a file to the config (changing `config`). 'merge' keeps the launchers
 * that already exist; 'replace' puts the imported ones in their place. A launcher whose image
 * is neither in the file nor on this machine starts with the theme's background.
 *
 * `builtIns`: the built-in launchers of this machine as they are now (changed or not). Claude
 * sessions and continued conversations start from the built-in Claude launcher, so a file never
 * changes what a built-in runs: one of the file is taken, when replacing, only if it runs the same
 * as here, and then only for how it looks.
 */
export function importLaunchers(config: Config, doc: unknown, mode: LaunchersImportMode, builtIns: Profile[] = []): LaunchersImportResult {
  const { launchers, order, images, invalid } = readDocument(doc);
  if (launchers.length === 0) throw new LaunchersFileError('The file has no launchers ShellYard can use.');
  // The same image is stored once, however many launchers use it.
  const stored = new Map<string, string | null>();
  const withImage = (p: Profile): Profile => {
    const name = p.background?.image;
    if (!p.background || !name) return p;
    if (!stored.has(name)) {
      const bytes = Object.hasOwn(images, name) ? embeddedBytes(images[name]) : null;
      stored.set(name, bytes ? saveImage(bytes) : readImage(name) ? name : null);
    }
    const image = stored.get(name) ?? null;
    return { ...p, background: image ? { ...p.background, image } : null };
  };

  const result: LaunchersImportResult = { added: 0, replaced: 0, skipped: 0, invalid };
  const added: string[] = [];
  for (const p of applyOrder(launchers, order, (l) => l.id)) {
    const at = config.profiles.findIndex((l) => l.id === p.id);
    // A built-in launcher (Claude Code, the shells found here) exists on every machine even when
    // never changed: a file must not replace it unless asked to, nor ever change what it runs.
    const builtIn = p.id.startsWith('builtin-');
    const here = builtIn ? builtIns.find((l) => l.id === p.id) : undefined;
    const exists = at >= 0 || builtIn;
    if (exists && (mode !== 'replace' || (builtIn && !(here && runsTheSame(here, p))))) {
      result.skipped++;
      continue;
    }
    if (at >= 0) {
      // A replaced launcher keeps its place. It keeps the environment it has on this machine only
      // while it runs the same: keys and tokens set for one command are not handed to another.
      const before = config.profiles[at]!;
      // A built-in keeps its model of here too, as one saved for the first time does below.
      config.profiles[at] = { ...withImage(p), env: runsTheSame(before, p) ? before.env : {}, ...(builtIn ? { model: before.model } : {}) };
      result.replaced++;
    } else {
      // A built-in never changed here is saved for the first time, with its environment and its
      // model of here: a file changes how it looks, not what it runs nor what that costs.
      config.profiles.push(here ? { ...withImage(p), env: here.env, model: here.model } : withImage(p));
      added.push(p.id);
      result.added++;
    }
  }
  // Without an order of their own the launchers follow the config, where the new ones are last
  // already; with one, the new ones are put at its end, after those the user placed. A built-in
  // launcher saved for the first time is not new to the order: it keeps the place it has there.
  const placed = new Set(config.profileOrder);
  const last = added.filter((id) => !(id.startsWith('builtin-') && placed.has(id)));
  if (config.profileOrder.length > 0) config.profileOrder = [...config.profileOrder.filter((id) => !last.includes(id)), ...last];
  return result;
}
