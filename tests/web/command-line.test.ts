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

  it('reads two double quotes inside quotes as one, and never takes a backslash for an escape', () => {
    expect(splitCommandLine('bash -lic "cd ""a b"" && claude"')).toEqual(['bash', '-lic', 'cd "a b" && claude']);
    expect(splitCommandLine('""""')).toEqual(['"']);
    expect(splitCommandLine('"C:\\Some Dir\\" -a')).toEqual(['C:\\Some Dir\\', '-a']);
    expect(splitCommandLine('"C:\\Program Files\\x.exe" -a')).toEqual(['C:\\Program Files\\x.exe', '-a']);
  });
});

describe('joinCommandLine', () => {
  it('writes a line that reads back as the same parts', () => {
    const parts = ['C:\\Program Files\\x.exe', '-a', 'two words', ''];
    expect(splitCommandLine(joinCommandLine(parts))).toEqual(parts);
    expect(joinCommandLine(['wsl', '-d', 'Ubuntu', '--', 'bash', '-lic', 'claude'])).toBe('wsl -d Ubuntu -- bash -lic claude');
  });

  it('keeps a part holding double quotes whole', () => {
    const parts = ['a b', 'cd "a b" && claude', '', 'a"b', 'C:\\x\\', '"', '"lead', 'trail"', 'C:\\Some Dir\\'];
    expect(splitCommandLine(joinCommandLine(parts))).toEqual(parts);
    for (const p of parts) expect(splitCommandLine(joinCommandLine(['x', p, 'y']))).toEqual(['x', p, 'y']);
    expect(joinCommandLine(['wsl', '--', 'bash', '-lic', 'cd "a b" && claude'])).toBe('wsl -- bash -lic "cd ""a b"" && claude"');
  });

  it('leaves a line written by hand as it reads', () => {
    const line = '"C:\\Program Files\\x.exe" -a';
    expect(joinCommandLine(splitCommandLine(line))).toBe(line);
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
