import { describe, expect, it } from 'vitest';
import { decideTitle, MAX_NAME, MAX_SUFFIX, type TitleState } from '../../src/server/session-title.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const input = (o: Partial<{ name: string; conversationId: string; prompt: string; current: string; fresh: boolean; firstPrompt: string }> = {}) => ({
  name: 'Payroll',
  conversationId: A,
  prompt: 'fix the export',
  current: undefined as string | undefined,
  ...o,
});
const held = (o: Partial<TitleState> = {}): TitleState => ({ conversationId: A, name: 'Payroll', suffix: 'fix the export', title: 'Payroll · fix the export', ...o });

describe('decideTitle', () => {
  describe('a conversation the state does not hold', () => {
    it('titles the first prompt of the first conversation', () => {
      const d = decideTitle(null, input());
      expect(d.emit).toBe('Payroll · fix the export');
      expect(d.state).toEqual(held());
    });

    it('titles an empty current title like an absent one', () => {
      expect(decideTitle(null, input({ current: '' })).emit).toBe('Payroll · fix the export');
    });

    it('titles a new conversation whose title is the previous one carried over by /clear', () => {
      const d = decideTitle(held(), input({ conversationId: B, prompt: 'second topic', current: 'Payroll · fix the export' }));
      expect(d.emit).toBe('Payroll · second topic');
      expect(d.state).toEqual({ conversationId: B, name: 'Payroll', suffix: 'second topic', title: 'Payroll · second topic', replaced: 'Payroll · fix the export' });
    });

    it('replaces a carried-over title of a conversation started by /clear, whatever the state says (a restored terminal)', () => {
      const d = decideTitle(null, input({ conversationId: B, prompt: 'add tests', current: 'Payroll · fix the export', fresh: true }));
      expect(d.emit).toBe('Payroll · add tests');
      expect(d.state).toEqual({ conversationId: B, name: 'Payroll', suffix: 'add tests', title: 'Payroll · add tests', replaced: 'Payroll · fix the export' });
    });

    it('after /clear keeps a title that is the user’s own (a /rename made before the first prompt), and never touches it', () => {
      const d = decideTitle(null, input({ conversationId: B, prompt: 'add tests', current: 'Bugfix X', fresh: true }));
      expect(d.emit).toBeNull();
      expect(d.state).toEqual({ conversationId: B, name: 'Payroll', suffix: null, title: 'Bugfix X' });
      expect(decideTitle(held(), input({ conversationId: B, current: 'Bugfix X', fresh: true })).emit).toBeNull();
    });

    it('after /clear replaces a carried title that is ours: the state’s, one with the name as prefix, or the name alone', () => {
      expect(decideTitle(held(), input({ conversationId: B, prompt: 'new', current: 'Payroll · fix the export', fresh: true })).emit).toBe('Payroll · new');
      expect(decideTitle(held({ name: 'Old', title: 'Old · x', suffix: 'x' }), input({ conversationId: B, prompt: 'new', current: 'Old · x', fresh: true })).emit).toBe('Payroll · new');
      expect(decideTitle(null, input({ conversationId: B, prompt: 'new', current: 'Payroll', fresh: true })).emit).toBe('Payroll · new');
    });

    it('takes the suffix from the first prompt of the conversation when it already has one', () => {
      const d = decideTitle(null, input({ prompt: 'ok go on', firstPrompt: 'fix the export\nplease' }));
      expect(d.emit).toBe('Payroll · fix the export please');
      expect(d.state.suffix).toBe('fix the export please');
    });

    it('takes the suffix from the prompt typed when the conversation has none yet', () => {
      expect(decideTitle(null, input({ prompt: 'ok go on' })).emit).toBe('Payroll · ok go on');
    });

    it('without the SessionStart of /clear, a title the state does not know is taken as the conversation’s own', () => {
      expect(decideTitle(null, input({ conversationId: B, current: 'Payroll · fix the export' })).emit).toBeNull();
    });

    it('titles a new conversation that carries no title over', () => {
      const d = decideTitle(held(), input({ conversationId: B, prompt: 'second topic' }));
      expect(d.emit).toBe('Payroll · second topic');
      expect(d.state.conversationId).toBe(B);
    });

    it('leaves a resumed conversation with a title of its own alone, and never manages it', () => {
      const d = decideTitle(null, input({ current: 'Something the user wrote' }));
      expect(d.emit).toBeNull();
      expect(d.state).toEqual({ conversationId: A, name: 'Payroll', suffix: null, title: 'Something the user wrote' });
      // A rename of the terminal later changes nothing for it.
      const later = decideTitle(d.state, input({ name: 'Other', current: 'Something the user wrote' }));
      expect(later.emit).toBeNull();
    });

    it('leaves a conversation that has our prefix alone, and takes its suffix back to follow renames', () => {
      const d = decideTitle(null, input({ current: 'Payroll · an older prompt' }));
      expect(d.emit).toBeNull();
      expect(d.state).toEqual({ conversationId: A, name: 'Payroll', suffix: 'an older prompt', title: 'Payroll · an older prompt' });
      const renamed = decideTitle(d.state, input({ name: 'Wages', current: 'Payroll · an older prompt' }));
      expect(renamed.emit).toBe('Wages · an older prompt');
    });

    it('adopts a title equal to the name as ours, with an empty suffix, so that a rename follows', () => {
      const d = decideTitle(null, input({ current: 'Payroll' }));
      expect(d.emit).toBeNull();
      expect(d.state).toEqual({ conversationId: A, name: 'Payroll', suffix: '', title: 'Payroll' });
      expect(decideTitle(d.state, input({ name: 'Wages', current: 'Payroll' })).emit).toBe('Wages');
    });

    it('a different state from another conversation with a foreign title is also left alone', () => {
      const d = decideTitle(held(), input({ conversationId: B, current: 'Resumed by hand' }));
      expect(d.emit).toBeNull();
      expect(d.state).toMatchObject({ conversationId: B, suffix: null, title: 'Resumed by hand' });
    });
  });

  describe('the conversation the state holds', () => {
    it('says nothing at the second prompt', () => {
      const d = decideTitle(held(), input({ prompt: 'and now this', current: 'Payroll · fix the export' }));
      expect(d.emit).toBeNull();
      expect(d.state).toEqual(held());
    });

    it('sends the title again when Claude Code reports none: once set, a title is in every later hook input, so it did not land', () => {
      const d = decideTitle(held(), input({ prompt: 'and now this' }));
      expect(d.emit).toBe('Payroll · fix the export');
      expect(d.state).toEqual(held());
    });

    it('does not send again a title that is not ours when none is reported', () => {
      expect(decideTitle(held({ suffix: null, title: 'Foreign' }), input()).emit).toBeNull();
    });

    it('follows a rename of the terminal, keeping the suffix', () => {
      const d = decideTitle(held(), input({ name: 'Wages', current: 'Payroll · fix the export' }));
      expect(d.emit).toBe('Wages · fix the export');
      expect(d.state).toEqual(held({ name: 'Wages', title: 'Wages · fix the export' }));
    });

    it('follows a rename of the terminal when no current title is sent', () => {
      expect(decideTitle(held(), input({ name: 'Wages' })).emit).toBe('Wages · fix the export');
    });

    it('follows a rename to a title with no suffix when the prompt was empty', () => {
      const first = decideTitle(null, input({ prompt: '   ' }));
      expect(first.emit).toBe('Payroll');
      expect(decideTitle(first.state, input({ name: 'Wages', prompt: 'x', current: 'Payroll' })).emit).toBe('Wages');
    });

    it('sends our title again when, after replacing a carried one, the carried one is still reported (the first answer was lost)', () => {
      const first = decideTitle(null, input({ conversationId: B, prompt: 'add tests', current: 'Payroll · old', fresh: true }));
      expect(first.emit).toBe('Payroll · add tests');
      expect(first.state.replaced).toBe('Payroll · old');
      const again = decideTitle(first.state, input({ conversationId: B, prompt: 'more', current: 'Payroll · old' }));
      expect(again.emit).toBe('Payroll · add tests');
      expect(again.state.suffix).toBe('add tests');
      // Landed: the replaced title is forgotten, and a later rename inside Claude Code is the user's.
      const landed = decideTitle(again.state, input({ conversationId: B, prompt: 'more', current: 'Payroll · add tests' }));
      expect(landed.emit).toBeNull();
      expect(landed.state.replaced).toBeUndefined();
      const renamed = decideTitle(landed.state, input({ conversationId: B, current: 'Payroll · old' }));
      expect(renamed.emit).toBeNull();
      expect(renamed.state.suffix).toBeNull();
    });

    it('still gives a conversation up when the title reported is neither ours nor the one replaced', () => {
      const first = decideTitle(null, input({ conversationId: B, current: 'Payroll · old', fresh: true }));
      const d = decideTitle(first.state, input({ conversationId: B, current: 'Mine' }));
      expect(d.emit).toBeNull();
      expect(d.state).toMatchObject({ suffix: null, title: 'Mine' });
    });

    it('stops managing a title the user renamed in Claude Code', () => {
      const d = decideTitle(held(), input({ current: 'My own name' }));
      expect(d.emit).toBeNull();
      expect(d.state).toEqual(held({ suffix: null, title: 'My own name' }));
      // Nor does a rename of the terminal overwrite it afterwards.
      expect(decideTitle(d.state, input({ name: 'Wages', current: 'My own name' })).emit).toBeNull();
    });

    it('does not overwrite a title the user renamed at the very prompt where the terminal was renamed', () => {
      const d = decideTitle(held(), input({ name: 'Wages', current: 'My own name' }));
      expect(d.emit).toBeNull();
      expect(d.state.suffix).toBeNull();
    });

    it('does not rename a conversation whose title was never ours, when the terminal is renamed', () => {
      const d = decideTitle(held({ suffix: null, title: 'Foreign' }), input({ name: 'Wages', current: 'Foreign' }));
      expect(d.emit).toBeNull();
    });

    it('never emits the title the conversation already has', () => {
      // /clear in a terminal whose name and first prompt give the same title again.
      const d = decideTitle(held(), input({ conversationId: B, current: 'Payroll · fix the export' }));
      expect(d.emit).toBeNull();
      expect(d.state).toEqual(held({ conversationId: B }));
    });
  });

  describe('the pieces of the title', () => {
    it('are cleaned of control characters and bidi overrides, and of runs of white space, in the prompt and in the name', () => {
      const d = decideTitle(null, input({ name: ' Pay\nroll\u202e ', prompt: 'fix \x1b[31mred\x1b[0m\u0007 text\t\r\n here\u2066' }));
      expect(d.state.name).toBe('Pay roll');
      expect(d.emit).toBe('Pay roll · fix [31mred[0m text here');
    });

    it('follow a rename compared after cleaning, so that a name that only differs by what is cleaned is no rename', () => {
      const first = decideTitle(null, input({ name: 'A\nB' }));
      expect(decideTitle(first.state, input({ name: 'A B', current: first.emit! })).emit).toBeNull();
    });

    it('cut the name at 100 code points with an ellipsis, so that the hook never cuts a title and the next prompt is no rename', () => {
      const d = decideTitle(null, input({ name: 'n'.repeat(300), prompt: 'p'.repeat(300) }));
      expect([...d.state.name]).toHaveLength(MAX_NAME);
      expect(d.emit!.length).toBeLessThanOrEqual(MAX_NAME + 3 + MAX_SUFFIX);
      expect(MAX_NAME).toBe(100);
      const next = decideTitle(d.state, input({ name: 'n'.repeat(300), prompt: 'again', current: d.emit! }));
      expect(next.emit).toBeNull();
      expect(next.state.suffix).not.toBeNull();
    });

    it('give no title at all when nothing is left of both', () => {
      expect(decideTitle(null, input({ name: '\u0007', prompt: '' })).emit).toBeNull();
    });
  });

  describe('the suffix', () => {
    const suffixOf = (prompt: string) => decideTitle(null, input({ prompt })).state.suffix;

    it('is the prompt on one line, trimmed', () => {
      expect(suffixOf('  first line\n\n second \t line  ')).toBe('first line second line');
    });

    it('is empty for an empty prompt, and the title is the name alone', () => {
      expect(suffixOf('')).toBe('');
      expect(decideTitle(null, input({ prompt: ' \n ' })).emit).toBe('Payroll');
    });

    it('is cut with an ellipsis to the limit', () => {
      const s = suffixOf('x'.repeat(200))!;
      expect(s).toBe('x'.repeat(MAX_SUFFIX - 1) + '…');
      expect([...s]).toHaveLength(MAX_SUFFIX);
      expect(MAX_SUFFIX).toBe(48);
    });

    it('is kept whole at exactly the limit', () => {
      expect(suffixOf('y'.repeat(MAX_SUFFIX))).toBe('y'.repeat(MAX_SUFFIX));
    });

    it('does not cut a surrogate pair in two', () => {
      const s = suffixOf('😀'.repeat(60))!;
      expect([...s]).toHaveLength(MAX_SUFFIX);
      expect(s.endsWith('…')).toBe(true);
    });
  });
});
