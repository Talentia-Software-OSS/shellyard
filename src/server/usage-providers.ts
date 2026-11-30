import { CLAUDE_USAGE } from './claude-usage.js';
import type { UsageProvider } from './usage.js';

/**
 * Every provider whose usage ShellYard reads, the main one first. A new provider adds its
 * usage source (what it is, and the code that reads its reports or files) and is listed here.
 */
export const USAGE_PROVIDERS: readonly UsageProvider[] = [CLAUDE_USAGE];
