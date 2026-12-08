/**
 * How much the interface moves. "reduced" keeps colours and values but drops sweeps, pulses
 * and rolling digits; "off" also drops the decorative instruments.
 */
export type EffectsLevel = 'full' | 'reduced' | 'off';

const LEVELS: readonly string[] = ['full', 'reduced', 'off'];
const EFFECTS_KEY = 'shellyard-effects';
const SOUND_KEY = 'shellyard-sound';
const BAR_LIMITS_KEY = 'shellyard-bar-limits';
const PASTE_WARNING_KEY = 'shellyard-multiline-paste-warning';

/** Which plan limits the top bar shows: Claude Code's current session, its current week, or both. */
export type BarLimits = 'both' | 'session' | 'week';
const BAR_LIMITS: readonly string[] = ['both', 'session', 'week'];

export function resolveBarLimits(saved: string | null): BarLimits {
  return saved !== null && BAR_LIMITS.includes(saved) ? (saved as BarLimits) : 'both';
}

/** The saved choice if there is one; otherwise the system's preference about motion. */
export function resolveEffects(saved: string | null, prefersReducedMotion: boolean): EffectsLevel {
  if (saved !== null && LEVELS.includes(saved)) return saved as EffectsLevel;
  return prefersReducedMotion ? 'reduced' : 'full';
}

// These preferences belong to this browser only, so they live in its storage.

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not remembered next time; it still applies now.
  }
}

export function loadEffects(): EffectsLevel {
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  return resolveEffects(read(EFFECTS_KEY), reduced);
}

export function saveEffects(level: EffectsLevel): void {
  write(EFFECTS_KEY, level);
}

/** Sound is on until the user switches it off. */
export function resolveSound(saved: string | null): boolean {
  return saved !== 'off';
}

export function loadSound(): boolean {
  return resolveSound(read(SOUND_KEY));
}

export function saveSound(on: boolean): void {
  write(SOUND_KEY, on ? 'on' : 'off');
}

export function loadBarLimits(): BarLimits {
  return resolveBarLimits(read(BAR_LIMITS_KEY));
}

export function saveBarLimits(choice: BarLimits): void {
  write(BAR_LIMITS_KEY, choice);
}

/** Whether a right-click paste of several lines asks first; on until the user switches it off. */
export function loadPasteWarning(): boolean {
  return read(PASTE_WARNING_KEY) !== 'off';
}

export function savePasteWarning(on: boolean): void {
  write(PASTE_WARNING_KEY, on ? 'on' : 'off');
}
