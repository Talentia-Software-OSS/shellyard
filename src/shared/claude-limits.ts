/**
 * The limits of a Claude plan, in the order they are shown, named as Claude Code's /usage names
 * them. Shared by Claude Code's usage source and by the web client, which draws these dials as
 * "no data" until the first usage message arrives. Fable's weekly limit is kept apart from the
 * all-models one and is optional: it exists only once a status payload has carried it, and it is
 * shown on its own panel in the usage view, never in the top bar.
 */
export const CLAUDE_LIMITS: Array<{ key: string; label: string; short: string; hero: boolean; optional?: boolean }> = [
  { key: 'seven_day', label: 'Current week', short: 'Week', hero: false },
  { key: 'five_hour', label: 'Current session', short: 'Session', hero: true },
  { key: 'fable', label: 'Fable weekly', short: 'Fable', hero: false, optional: true },
];
