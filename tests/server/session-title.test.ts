import { describe, expect, it } from 'vitest';
import { decideTitle, isBlankName, MAX_NAME, MAX_SUFFIX, type TitleState } from '../../src/server/session-title.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const input = (o: Partial<{ name: string; conversationId: string; prompt: string; current: string; fresh: boolean; firstPrompt: string; previousName: string }> = {}) => ({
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

    it('replaces, after /clear, a carried title of the form "<x> · <y>" even when no state remembers it (a restart after a terminal rename)', () => {
      const d = decideTitle(null, input({ conversationId: B, prompt: 'add tests', current: 'Old · x', fresh: true }));
      expect(d.emit).toBe('Payroll · add tests');
      // Not kept as the title to expect back: it only looks ours, and may be another conversation's, the user's.
      expect(d.state).toMatchObject({ suffix: 'add tests' });
      expect(d.state.replaced).toBeUndefined();
      // Without the separator, or with nothing on one side of it, the title is the user's.
      for (const mine of ['My title', ' · x', 'Old · ']) {
        expect(decideTitle(null, input({ conversationId: B, current: mine, fresh: true })).emit).toBeNull();
      }
      // Not after a /clear: a title found at a first prompt of a conversation the state does not hold is left as it is.
      expect(decideTitle(null, input({ conversationId: B, current: 'Old · x' })).emit).toBeNull();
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

    it('removes the characters that show nothing (soft hyphen, word joiner, Hangul fillers, braille blank) from a name', () => {
      const invisible = '\u00ad\u2060\u3164\u115f\u2800';
      expect(decideTitle(null, input({ name: `Pay${invisible}roll` })).emit).toBe('Payroll · fix the export');
      expect(decideTitle(null, input({ name: invisible })).state.name).toBe('');
      expect(isBlankName(invisible)).toBe(true);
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
      expect(d.state).toEqual(held({ resent: 1 }));
    });

    it('does not send again a title that is not ours when none is reported', () => {
      expect(decideTitle(held({ suffix: null, title: 'Foreign' }), input()).emit).toBeNull();
    });

    it('follows a rename of the terminal, keeping the suffix', () => {
      const d = decideTitle(held(), input({ name: 'Wages', current: 'Payroll · fix the export' }));
      expect(d.emit).toBe('Wages · fix the export');
      expect(d.state).toEqual(held({ name: 'Wages', title: 'Wages · fix the export', replaced: 'Payroll · fix the export' }));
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

    describe('a carried title that is ours only by its shape', () => {
      const cleared = () => decideTitle(null, input({ conversationId: B, prompt: 'add tests', current: 'Old · x', fresh: true }));

      it('is replaced again when it is reported again (the first answer was lost), not taken for a rename of the user', () => {
        const first = cleared();
        expect(first.emit).toBe('Payroll · add tests');
        expect(first.state.carried).toBe('Old · x');
        expect(first.state.replaced).toBeUndefined();
        const again = decideTitle(first.state, input({ conversationId: B, prompt: 'more', current: 'Old · x' }));
        expect(again.emit).toBe('Payroll · add tests');
        expect(again.state.suffix).toBe('add tests');
      });

      it('is sent again a few times only, and then the title is left alone', () => {
        let d = cleared();
        const emits: (string | null)[] = [];
        for (let i = 0; i < 4; i++) {
          d = decideTitle(d.state, input({ conversationId: B, prompt: 'more', current: 'Old · x' }));
          emits.push(d.emit);
        }
        expect(emits).toEqual(['Payroll · add tests', 'Payroll · add tests', null, null]);
        expect(d.state.suffix).toBe('add tests');
      });

      it('is forgotten once our title is reported back: a later report of it is a rename by the user', () => {
        const landed = decideTitle(cleared().state, input({ conversationId: B, prompt: 'more', current: 'Payroll · add tests' }));
        expect(landed.state.carried).toBeUndefined();
        const renamed = decideTitle(landed.state, input({ conversationId: B, prompt: 'more', current: 'Old · x' }));
        expect(renamed.emit).toBeNull();
        expect(renamed.state.suffix).toBeNull();
      });

      it('is not taken for ours when another conversation of the terminal comes back with it', () => {
        const back = decideTitle(cleared().state, input({ conversationId: A, prompt: 'fix export', current: 'Old · x' }));
        expect(back.emit).toBeNull();
        expect(back.state).toMatchObject({ conversationId: A, suffix: null, title: 'Old · x' });
      });
    });

    it('sends the new title again when the answer to a terminal rename was lost, so that the old title reported is no user rename', () => {
      const renamed = decideTitle(held(), input({ name: 'Wages', current: 'Payroll · fix the export' }));
      expect(renamed.emit).toBe('Wages · fix the export');
      expect(renamed.state.replaced).toBe('Payroll · fix the export');
      // The answer was lost: the next prompt still reports the old title.
      const again = decideTitle(renamed.state, input({ name: 'Wages', prompt: 'more', current: 'Payroll · fix the export' }));
      expect(again.emit).toBe('Wages · fix the export');
      expect(again.state.suffix).toBe('fix the export');
      // Landed: the replaced title is forgotten.
      const landed = decideTitle(again.state, input({ name: 'Wages', prompt: 'more', current: 'Wages · fix the export' }));
      expect(landed.emit).toBeNull();
      expect(landed.state.replaced).toBeUndefined();
      expect(landed.state.suffix).toBe('fix the export');
    });

    it.each([true, false])('leaves the title of a user /rename alone after /clear (fresh %s), though it is the one the state holds', (fresh) => {
      const first = decideTitle(null, input({ prompt: 'fix the bug' }));
      expect(first.emit).toBe('Payroll · fix the bug');
      const renamed = decideTitle(first.state, input({ prompt: 'more', current: 'my thing' }));
      expect(renamed.state.suffix).toBeNull();
      const again = decideTitle(renamed.state, input({ prompt: 'more', current: 'my thing' }));
      const cleared = decideTitle(again.state, input({ conversationId: B, prompt: 'new work', current: 'my thing', fresh }));
      expect(cleared.emit).toBeNull();
      expect(cleared.state.suffix).toBeNull();
    });

    it('cleans and cuts the suffix taken from a title of ours already there, so that a terminal rename stays within the bound', () => {
      const resumed = 'Payroll · ' + 'x'.repeat(90) + '\u001b[31m' + 'y'.repeat(90);
      const adopted = decideTitle(null, input({ conversationId: B, current: resumed }));
      expect(adopted.emit).toBeNull();
      // Adopting changes nothing on the next prompt: the title reported is the one held, no rename.
      const same = decideTitle(adopted.state, input({ conversationId: B, prompt: 'more', current: resumed }));
      expect(same.emit).toBeNull();
      expect(same.state.suffix).not.toBeNull();
      const renamed = decideTitle(same.state, input({ conversationId: B, name: 'n'.repeat(MAX_NAME), current: resumed }));
      expect(renamed.emit).not.toBeNull();
      expect(renamed.emit).not.toMatch(/\u001b/);
      expect([...renamed.emit!].length).toBeLessThanOrEqual(MAX_NAME + 3 + MAX_SUFFIX);
      // The old title comes back when that answer is lost: still no user rename.
      const lost = decideTitle(renamed.state, input({ conversationId: B, name: 'n'.repeat(MAX_NAME), prompt: 'more', current: resumed }));
      expect(lost.emit).toBe(renamed.emit);
    });

    it('does not take a user title replaced by /clear on the "<x> · <y>" shape alone for the one a lost answer left, when that conversation is resumed', () => {
      const first = decideTitle(null, input({ prompt: 'x' }));
      const renamed = decideTitle(first.state, input({ prompt: 'y', current: 'Alpha · beta' }));
      expect(renamed.state.suffix).toBeNull();
      const cleared = decideTitle(renamed.state, input({ conversationId: B, prompt: 'add tests', current: 'Alpha · beta', fresh: true }));
      expect(cleared.emit).toBe('Payroll · add tests');
      // The user resumes the first conversation before B's next prompt.
      const back = decideTitle(cleared.state, input({ conversationId: A, prompt: 'fix export', current: 'Alpha · beta' }));
      expect(back.emit).toBeNull();
    });

    it('adopts a title of the name the terminal had before it was renamed with no state held, and follows to the new name', () => {
      const d = decideTitle(null, input({ name: 'U', previousName: 'T', current: 'T · fix export' }));
      expect(d.emit).toBe('U · fix export');
      expect(d.state).toMatchObject({ name: 'U', suffix: 'fix export', title: 'U · fix export', replaced: 'T · fix export' });
      expect(decideTitle(null, input({ name: 'U', previousName: 'T', current: 'T' })).emit).toBe('U');
      // A title that is not the previous name's is the user's.
      expect(decideTitle(null, input({ name: 'U', previousName: 'T', current: 'Mine · x' })).emit).toBeNull();
    });

    it('titles a /clear conversation that carries the title a lost terminal rename was to replace, instead of leaving it to the user', () => {
      const renamed = decideTitle(held(), input({ name: 'Wages', current: 'Payroll · fix the export' }));
      for (const fresh of [true, false]) {
        const d = decideTitle(renamed.state, input({ name: 'Wages', conversationId: B, prompt: 'second topic', current: 'Payroll · fix the export', fresh }));
        expect(d.emit).toBe('Wages · second topic');
        expect(d.state).toMatchObject({ conversationId: B, suffix: 'second topic', replaced: 'Payroll · fix the export' });
      }
    });

    it('gives up after the cap when the old title is reported at every prompt, and keeps the state so that a real /rename is still the user’s', () => {
      const W = 'Wages · fix the export';
      const old = 'Payroll · fix the export';
      let s = decideTitle(held(), input({ name: 'Wages', current: old })).state;
      const out: (string | null)[] = [];
      for (let i = 0; i < 5; i++) {
        const d = decideTitle(s, input({ name: 'Wages', prompt: `p${i}`, current: old }));
        s = d.state;
        out.push(d.emit);
      }
      expect(out).toEqual([W, W, null, null, null]);
      expect(s).toMatchObject({ suffix: 'fix the export', title: W, replaced: old });
      const mine = decideTitle(s, input({ name: 'Wages', current: 'My own name' }));
      expect(mine.emit).toBeNull();
      expect(mine.state.suffix).toBeNull();
    });

    it('follows a second terminal rename made before the first one landed', () => {
      const first = decideTitle(held(), input({ name: 'Wages', current: 'Payroll · fix the export' }));
      expect(first.emit).toBe('Wages · fix the export');
      const second = decideTitle(first.state, input({ name: 'Pay2', current: 'Payroll · fix the export' }));
      expect(second.emit).toBe('Pay2 · fix the export');
      expect(second.state.suffix).toBe('fix the export');
    });

    it('still leaves a real /rename alone after a terminal rename whose answer has not been seen', () => {
      const renamed = decideTitle(held(), input({ name: 'Wages', current: 'Payroll · fix the export' }));
      const d = decideTitle(renamed.state, input({ name: 'Wages', current: 'My own name' }));
      expect(d.emit).toBeNull();
      expect(d.state).toMatchObject({ suffix: null, title: 'My own name' });
    });

    describe('when Claude Code never reports a title', () => {
      const prompts = (state: TitleState, n: number, o: Parameters<typeof input>[0] = {}): (string | null)[] => {
        const out: (string | null)[] = [];
        for (let i = 0; i < n; i++) {
          const d = decideTitle(state, input({ prompt: `p${i}`, ...o }));
          state = d.state;
          out.push(d.emit);
        }
        return out;
      };
      const T = 'Payroll · fix the export';

      it('sends once and resends twice, then stays silent', () => {
        // held() stands for the state after the first send: three more prompts, none reporting a title.
        expect(prompts(held(), 5)).toEqual([T, T, null, null, null]);
      });

      it('starts counting again once the title is reported back as ours', () => {
        const a = decideTitle(held(), input());
        const b = decideTitle(a.state, input());
        expect([a.emit, b.emit]).toEqual([T, T]);
        const landed = decideTitle(b.state, input({ current: T }));
        expect(landed.emit).toBeNull();
        expect(prompts(landed.state, 4)).toEqual([T, T, null, null]);
      });

      it('starts counting again on a new conversation', () => {
        let s = held();
        for (let i = 0; i < 4; i++) s = decideTitle(s, input()).state;
        expect(decideTitle(s, input()).emit).toBeNull();
        const next = decideTitle(s, input({ conversationId: B, prompt: 'second topic' }));
        expect(next.emit).toBe('Payroll · second topic');
        expect(prompts(next.state, 3, { conversationId: B })).toEqual(['Payroll · second topic', 'Payroll · second topic', null]);
      });

      it('starts counting again on a terminal rename, bounded the same way', () => {
        let s = held();
        for (let i = 0; i < 4; i++) s = decideTitle(s, input()).state;
        expect(decideTitle(s, input()).emit).toBeNull();
        const W = 'Wages · fix the export';
        expect(prompts(s, 5, { name: 'Wages' })).toEqual([W, W, W, null, null]);
      });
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

    it('are cleaned of the zero-width characters that show nothing, and of byte order marks', () => {
      const d = decideTitle(null, input({ name: 'Pay\u200broll\u200e\u200f\u061c\ufeff', prompt: 'a\u200bb' }));
      expect(d.state.name).toBe('Payroll');
      expect(d.emit).toBe('Payroll · ab');
    });

    it('keep the joiners that are part of a character: emoji with a skin tone or in a family, a ZWNJ inside a word', () => {
      const technologist = '👩🏽‍💻';
      const family = '👨‍👩‍👧';
      const persian = 'می\u200cخواهم';
      for (const text of [technologist, family, persian]) {
        const d = decideTitle(null, input({ name: text, prompt: text }));
        expect(d.state.name).toBe(text);
        expect(d.state.suffix).toBe(text);
      }
    });

    it('cut on grapheme boundaries, and within the limit in code points: never through an emoji sequence or between a letter and its combining mark', () => {
      const family = '👨‍👩‍👧';
      const d = decideTitle(null, input({ name: 'n', prompt: 'a'.repeat(MAX_SUFFIX - 5) + family + 'tail' }));
      // 43 letters and the family (5 code points) would be 48: the family is left out whole, the ellipsis counted.
      expect(d.state.suffix).toBe('a'.repeat(MAX_SUFFIX - 5) + '…');
      const accent = decideTitle(null, input({ name: 'n', prompt: 'a'.repeat(MAX_SUFFIX - 2) + 'e\u0301' + 'tail' }));
      expect(accent.state.suffix).toBe('a'.repeat(MAX_SUFFIX - 2) + '…');
      const fits = decideTitle(null, input({ name: 'n', prompt: 'a'.repeat(MAX_SUFFIX - 3) + 'e\u0301' + 'tail' }));
      expect(fits.state.suffix).toBe('a'.repeat(MAX_SUFFIX - 3) + 'e\u0301…');
    });

    it('keep a title of emoji within the limits in code points, ending on a whole one, so that the hook never cuts it', () => {
      const family = '👨‍👩‍👧';
      const d = decideTitle(null, input({ name: family.repeat(47), prompt: family.repeat(47) }));
      expect(Array.from(d.state.suffix!).length).toBeLessThanOrEqual(MAX_SUFFIX);
      expect(d.state.suffix).toBe(family.repeat(9) + '…');
      expect(Array.from(d.state.name).length).toBeLessThanOrEqual(MAX_NAME);
      expect(d.state.name).toBe(family.repeat(19) + '…');
      expect(Array.from(d.emit!).length).toBeLessThanOrEqual(MAX_NAME + 3 + MAX_SUFFIX);
      // A very long prompt is cut without being segmented to its end.
      const big = decideTitle(null, input({ prompt: family.repeat(200_000) }));
      expect(big.state.suffix).toBe(family.repeat(9) + '…');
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
