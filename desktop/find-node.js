import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The Node program on PATH, or null. The server must run on real Node, not on the Electron
 * binary: it hands its own executable path to Claude Code's hooks and status line.
 */
export function findNode(env = process.env, platform = process.platform) {
  const pathVar = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  // A relative entry (".", or an empty one) would depend on the folder the app runs in, and the
  // node.exe checked here could then differ from the one realNode runs from the home folder: the
  // server refuses them too (resolveExecutable).
  const dirs = ((pathVar && env[pathVar]) || '').split(delimiter).filter((dir) => dir && isAbsolute(dir));
  const names = platform === 'win32' ? ['node.exe'] : ['node'];
  for (const dir of dirs) for (const n of names) if (isFile(join(dir, n))) return join(dir, n);
  return null;
}

/**
 * The node.exe that actually runs when `node` is started, on Windows. Version managers (nvm for
 * Windows 2, Volta, Scoop, Chocolatey) put a small node.exe on PATH that only starts the real one.
 * The server is started detached, without a console, so the real node the shim starts gets a
 * console of its own, and Windows Terminal shows it as a window behind the app for as long as the
 * server runs. Asked once here, with the console hidden, the real node is started directly and
 * no window ever opens. Anything unexpected keeps the program found: it worked before, with the
 * window.
 */
/** execFile as a promise of its output: the app's main thread goes on while the program answers. */
function execFileText(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(file, args, opts, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });
}

export async function realNode(node, platform = process.platform, run = execFileText, onFallback = () => {}) {
  if (platform !== 'win32' || !node) return node;
  try {
    const out = await run(node, ['-p', 'process.execPath'], {
      encoding: 'utf8',
      windowsHide: true,
      // Asked before any window shows: a shim that hangs must not keep the app from starting.
      timeout: 4000,
      // Every stream redirected, none inherited: only then is the shim's console created hidden.
      stdio: ['ignore', 'pipe', 'ignore'],
      // Some managers (Volta) pick the version from the folder; the server starts in the user's.
      cwd: homedir(),
      // Options of the user's own that could print something else or refuse -p.
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    const real = String(out).trim();
    if (isAbsolute(real) && basename(real).toLowerCase() === 'node.exe' && isFile(real)) return real;
    onFallback(`it answered ${JSON.stringify(real.slice(0, 200))}, not a node.exe that exists`);
    return node;
  } catch (e) {
    onFallback(e instanceof Error ? e.message : String(e));
    return node;
  }
}

/**
 * realNode asked once per program for the life of the app: it starts a process and may take
 * seconds, and the app opens its window again and again (the tray, a second instance). It never
 * holds up the app's main thread, and openings while it is out wait for the same answer. A
 * fallback to the program found is said once, in the log, since the console window behind the
 * app it brings back would otherwise go unexplained; it is not kept, so a look that failed once
 * (a scan holding the shim up at boot) is tried again at the next opening.
 */
export function rememberedRealNode(resolve = realNode, log = (message) => console.warn(message)) {
  const known = new Map();
  const asking = new Map();
  const told = new Set();
  return async (node) => {
    if (known.has(node)) return known.get(node);
    let pending = asking.get(node);
    if (!pending) {
      let fellBack = false;
      pending = Promise.resolve(
        resolve(node, process.platform, undefined, (why) => {
          fellBack = true;
          if (!told.has(node)) log(`ShellYard: the node.exe that ${node} starts could not be told (${why}); the server is started through it.`);
          told.add(node);
        }),
      )
        .then((real) => {
          if (!fellBack) known.set(node, real);
          return real;
        })
        .finally(() => asking.delete(node));
      asking.set(node, pending);
    }
    return pending;
  };
}
