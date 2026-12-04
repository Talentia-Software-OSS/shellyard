import { describe, expect, it } from 'vitest';
import { joinCommandLine, looksLikeWslClaude, splitCommandLine } from '../../src/web/command-line.js';

describe('splitCommandLine', () => {
  it('splits a program from its arguments', () => {
    expect(splitCommandLine('  wsl -d  Ubuntu ')).toEqual(['wsl', '-d', 'Ubuntu']);
  });

  it('keeps a quoted path with spaces in one part', () => {
    expect(splitCommandLine('"C:\Program Files\Git\bin\bash.exe" --login')).toEqual(['C:\Program Files\Git\bin\bash.exe', '--login']);
  });

  it('keeps an empty quoted argument', () => {
    expect(splitCommandLine('cmd ""')).toEqual(['cmd', '']);
  });

  it('gives nothing for a blank line', () => {
    expect(splitCommandLine('   ')).toEqual([]);
  });
});

describe('joinCommandLine', () => {
  it('writes a line that reads back as the same parts', () => {
    const parts = ['C:\\Program Files\\x.exe', '-a', 'two words', ''];
    expect(splitCommandLine(joinCommandLine(parts))).toEqual(parts);
    expect(joinCommandLine(['wsl', '-d', 'Ubuntu', '--', 'bash', '-lic', 'claude'])).toBe('wsl -d Ubuntu -- bash -lic claude');
  });
});

describe('looksLikeWslClaude', () => {
  it('sees Claude Code started inside WSL, however the command is written', () => {
    expect(looksLikeWslClaude('wsl', ['-d', 'Ubuntu', '--', 'bash', '-lic', 'claude'])).toBe(true);
    expect(looksLikeWslClaude('C:\\Windows\\System32\\wsl.exe', ['--', 'bash', '-lic', 'cd x && claude --verbose'])).toBe(true);
    expect(looksLikeWslClaude('wsl', ['-e', '/home/u/.local/bin/claude'])).toBe(true);
    expect(looksLikeWslClaude('wsl', ['--', 'bash', '-lic', 'claude; exec bash'])).toBe(true);
    expect(looksLikeWslClaude('wsl', ['--', 'bash', '-lic', '(cd x && claude)'])).toBe(true);
  });
  it('leaves other launchers alone', () => {
    expect(looksLikeWslClaude('wsl', ['-d', 'Ubuntu'])).toBe(false);
    expect(looksLikeWslClaude('wsl', ['--', 'bash', '-lic', 'cd ~/claude-notes && vim'])).toBe(false);
    expect(looksLikeWslClaude('claude', [])).toBe(false);
  });
});
