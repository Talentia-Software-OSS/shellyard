import { execFile, spawn, type ChildProcess } from 'node:child_process';

// Whether this computer's screen is locked: phone access switches off when it is, as whoever
// left the computer did not leave it open to the network.
//
// Asked of the system, only while phone access is on:
// - Windows: whether this session can open the input desktop. While the screen is locked the
//   input desktop is Winlogon's, which a user's process cannot open or switch to. (LogonUI.exe
//   running tells nothing: Windows 11 keeps it resident in the session once it has shown.)
//   One PowerShell helper reads it every few seconds while asked, and ends when no longer asked.
// - macOS: ioreg reports CGSSessionScreenIsLocked for the console user;
// - Linux: logind's LockedHint for this session.
// "unavailable" when it cannot be told (a tool missing or blocked, PowerShell's Add-Type refused
// by a locked-down policy): phone access then stays on, and its log says once that the lock
// cannot switch it off on this computer.

function run(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

export function ioregShowsLocked(output: string): boolean {
  return /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(output);
}

/** How often the Windows helper looks at the input desktop. */
const PROBE_SECONDS = 5;
/** The helper ends when nobody has asked for this long (phone access went off). */
const UNASKED_MS = 60_000;

/**
 * Prints "locked" or "unlocked" every few seconds, for as long as it runs: until ShellYard
 * (`parent`) is gone, or no longer reads it, even when it ended without a word.
 */
export function desktopScript(parent: number): string {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace ShellYard -Name Desk -MemberDefinition @'
[DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
[DllImport("user32.dll", SetLastError = true)] public static extern bool SwitchDesktop(IntPtr desktop);
[DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
'@
while ($true) {
  if (-not (Get-Process -Id ${parent} -ErrorAction SilentlyContinue)) { exit 0 }
  $locked = $true
  $h = [ShellYard.Desk]::OpenInputDesktop(0, $false, 0x0100)
  if ($h -ne [IntPtr]::Zero) {
    $locked = -not [ShellYard.Desk]::SwitchDesktop($h)
    [void][ShellYard.Desk]::CloseDesktop($h)
  }
  if ($locked) { [Console]::Out.WriteLine('locked') } else { [Console]::Out.WriteLine('unlocked') }
  [Console]::Out.Flush()
  Start-Sleep -Seconds ${PROBE_SECONDS}
}
`;
}

/** PowerShell's -EncodedCommand: the script as UTF-16LE, base64 (no quoting to get wrong). */
export function encodedCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Locked when the last two readings say so: a UAC prompt also takes the input desktop for a
 * moment, and is not a lock. Unlocked from the first reading that says so.
 */
export function lockedFromReadings(readings: readonly boolean[]): boolean | null {
  const last = readings.at(-1);
  if (last === undefined) return null;
  if (!last) return false;
  return readings.length >= 2 && readings.at(-2) === true ? true : null;
}

/**
 * What can be told of the lock: locked or not; null while it is not known yet; "unavailable"
 * when it cannot be read on this computer at all (phone access then says so in its log).
 */
export type LockReading = boolean | null | 'unavailable';

/** After a helper that ended without a reading, it is tried again this much later, then twice as late each time. */
const RETRY_MS = 5 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;

export interface DesktopWatchOptions {
  /** The helper to run (tests); by default PowerShell with desktopScript. */
  command?: () => [string, string[]];
  now?: () => number;
}

export class DesktopWatch {
  private child: ChildProcess | null = null;
  private readings: boolean[] = [];
  private askedAt = 0;
  private idle: ReturnType<typeof setInterval> | null = null;
  /** Helpers in a row that ended without a reading, and when to try again after the last. */
  private failures = 0;
  private retryAt = 0;

  constructor(private readonly o: DesktopWatchOptions = {}) {
    process.once('exit', () => this.stop());
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  locked(): LockReading {
    this.askedAt = this.now();
    if (!this.child && this.now() >= this.retryAt) this.start();
    // A helper that cannot run (PowerShell blocked, Add-Type refused under Constrained Language
    // Mode or AppLocker) ends at once: it is not started again every few seconds, and the lock
    // is reported as unreadable rather than as unknown.
    if (!this.child && this.failures > 0) return 'unavailable';
    return lockedFromReadings(this.readings);
  }

  private failed(): void {
    this.failures++;
    this.retryAt = this.now() + Math.min(RETRY_MS * 2 ** (this.failures - 1), RETRY_MAX_MS);
  }

  private start(): void {
    this.readings = [];
    const [file, args] = this.o.command?.() ?? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand(desktopScript(process.pid))]];
    let child: ChildProcess;
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      this.failed();
      return;
    }
    this.child = child;
    let heard = false;
    let rest = '';
    child.stdout?.on('data', (d: Buffer) => {
      const lines = (rest + String(d)).split(/\r?\n/);
      rest = lines.pop() ?? '';
      for (const line of lines) {
        const word = line.trim();
        if (word !== 'locked' && word !== 'unlocked') continue;
        heard = true;
        this.failures = 0;
        this.readings = [...this.readings.slice(-1), word === 'locked'];
      }
    });
    const gone = (): void => {
      if (this.child !== child) return;
      this.child = null;
      this.readings = [];
      if (this.idle) clearInterval(this.idle);
      this.idle = null;
      if (!heard) this.failed();
    };
    child.on('exit', gone);
    child.on('error', gone);
    child.unref();
    (child.stdout as { unref?: () => void } | null)?.unref?.();
    this.idle = setInterval(() => {
      if (this.now() - this.askedAt > UNASKED_MS) this.stop();
    }, UNASKED_MS / 2);
    this.idle.unref?.();
  }

  stop(): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.readings = [];
    if (this.idle) clearInterval(this.idle);
    this.idle = null;
    child.kill();
  }
}

let desktop: DesktopWatch | null = null;

export async function isScreenLocked(platform: NodeJS.Platform = process.platform): Promise<LockReading> {
  if (platform === 'win32') return (desktop ??= new DesktopWatch()).locked();
  if (platform === 'darwin') {
    const out = await run('ioreg', ['-n', 'Root', '-d1']);
    return out === null ? 'unavailable' : ioregShowsLocked(out);
  }
  const session = process.env.XDG_SESSION_ID;
  if (!session) return 'unavailable';
  const out = await run('loginctl', ['show-session', session, '-p', 'LockedHint', '--value']);
  return out === null ? 'unavailable' : out.trim() === 'yes';
}

/** Ends the Windows helper, if one runs (ShellYard stopping). */
export function stopScreenLockWatch(): void {
  desktop?.stop();
}
