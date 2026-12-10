/**
 * The limits of a Claude plan, in the order they are shown. Shared by Claude Code's usage
 * source and by the web client, which draws these dials as "no data" until the first usage
 * message arrives.
 */
export const CLAUDE_LIMITS: Array<{ key: string; label: string; short: string; hero: boolean }> = [
  { key: 'seven_day', label: 'Weekly limit', short: 'Weekly', hero: false },
  { key: 'five_hour', label: '5-hour limit', short: '5-hour', hero: true },
];
