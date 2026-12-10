import { CLAUDE_USAGE } from './claude-usage.js';
import { CODEX_USAGE, codexSessions } from './codex-usage.js';
import { claudeTranscripts } from './transcript-usage.js';
import type { UsageFileSource, UsageProvider } from './usage.js';

/**
 * Every provider whose usage ShellYard reads, the main one first. A new provider adds its
 * usage source (what it is, and the code that reads its reports or files) and is listed here.
 */
export const USAGE_PROVIDERS: readonly UsageProvider[] = [CLAUDE_USAGE, CODEX_USAGE];

/** Where the providers that keep their usage in files have it read from. */
export function usageFileSources(): UsageFileSource[] {
  return [claudeTranscripts(), codexSessions()];
}
