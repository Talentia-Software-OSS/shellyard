import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The organization's say on phone access: a machine policy the user cannot override.
//
// - Windows: HKLM\Software\Policies\ShellYard, value PhoneAccess (REG_DWORD), 0 to disable.
//   The Policies key is writable by administrators only, which is what Group Policy and Intune
//   deploy to.
// - Every system: a policy.json in a folder only administrators write to, with
//   {"phoneAccess": false}: %ProgramData%\ShellYard on Windows, /Library/Application Support/
//   ShellYard on macOS, /etc/shellyard elsewhere.
//
// A policy can only switch phone access off: nothing a policy says turns it on, so a file the
// user could write themselves (should the folder's permissions allow it) grants nothing.

export interface PhoneAccessPolicy {
  /** True when an organization policy forbids phone access. */
  disabled: boolean;
  /** Where that was said, for the log. */
  source: string | null;
}

export const POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\ShellYard';

export function policyFiles(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'win32') return [join(env.ProgramData ?? 'C:\\ProgramData', 'ShellYard', 'policy.json')];
  if (platform === 'darwin') return ['/Library/Application Support/ShellYard/policy.json'];
  return ['/etc/shellyard/policy.json'];
}

/** What `reg query` prints for the value: 0 (or "0", "false") disables. */
export function registryDisables(output: string): boolean {
  const dword = /PhoneAccess\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(output);
  if (dword) return Number.parseInt(dword[1]!, 16) === 0;
  const text = /PhoneAccess\s+REG_SZ\s+(\S+)/i.exec(output);
  return text !== null && /^(0|false|off|no)$/i.test(text[1]!);
}

/** Whether a policy.json disables phone access. */
export function fileDisables(text: string): boolean {
  try {
    const v = (JSON.parse(text) as { phoneAccess?: unknown } | null)?.phoneAccess;
    return v === false || v === 0 || (typeof v === 'string' && /^(0|false|off|no|disabled)$/i.test(v));
  } catch {
    return false;
  }
}

function queryRegistry(): Promise<string> {
  return new Promise((resolve) => {
    execFile('reg', ['query', POLICY_KEY, '/v', 'PhoneAccess'], { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

export interface PolicyReadOptions {
  platform?: NodeJS.Platform;
  files?: string[];
  /** Stands in for `reg query`, in tests. */
  registry?: () => Promise<string>;
}

export async function readPhoneAccessPolicy(o: PolicyReadOptions = {}): Promise<PhoneAccessPolicy> {
  const platform = o.platform ?? process.platform;
  if (platform === 'win32') {
    const out = await (o.registry ?? queryRegistry)();
    if (registryDisables(out)) return { disabled: true, source: `${POLICY_KEY}\\PhoneAccess` };
  }
  for (const file of o.files ?? policyFiles(platform)) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (fileDisables(text)) return { disabled: true, source: file };
  }
  return { disabled: false, source: null };
}
