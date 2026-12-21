// The title Claude Code shows for a conversation in /resume, for a terminal whose name the user
// chose: `<terminal name> · <start of the conversation's first prompt>`. The name alone would
// make every conversation of the terminal look the same; the prompt tells them apart.

const SEPARATOR = ' · ';
/** Characters of the prompt kept in the title, the ellipsis included. */
export const MAX_SUFFIX = 48;
/**
 * Same for the terminal's name. With the separator a title is at most 151 characters, under what
 * the hook prints (see hook.ts), so that the title Claude Code reports back is the one given.
 */
export const MAX_NAME = 100;

/**
 * What was decided for the conversation a terminal holds. A null `suffix` means the title of the
 * conversation is not ours (the user, or an earlier run, gave it): it is never touched.
 */
export interface TitleState {
  conversationId: string;
  name: string;
  suffix: string | null;
  title: string;
  /**
   * The title this one replaced (carried over by /clear, or the one before a terminal rename), when
   * ours by name, prefix or state (see `carried`), until ours is seen reported back: if it is reported again, the answer was lost and ours is
   * sent again.
   */
  replaced?: string;
  /**
   * The title /clear carried over when it is ours only by its shape (`<x> · <y>` under another name),
   * until ours is seen reported back: if it is reported again, the answer was lost and ours is sent
   * again. Apart from `replaced` on purpose: that one is taken for ours when another conversation
   * comes back with it, and a title that only looks ours may be the user's.
   */
  carried?: string;
  /**
   * Times ours was sent again because no title was reported, since it was last sent or seen
   * reported: a Claude Code that ignores the title never reports one, and is not answered forever.
   */
  resent?: number;
}

/** Times a title is sent again when none is reported back, after the first send. */
const MAX_RESENDS = 2;

export interface TitleInput {
  /** The terminal's name now. */
  name: string;
  /** The conversation the prompt belongs to (the hook's session_id). */
  conversationId: string;
  prompt: string;
  /**
   * The conversation's first prompt, when it already has one (a terminal renamed mid-way): the
   * suffix comes from it, not from the prompt typed now.
   */
  firstPrompt?: string;
  /** The title the conversation has now (the hook's session_title), if it has one. */
  current?: string;
  /**
   * The conversation was started by /clear (its SessionStart said so): a title it carries is the
   * previous conversation's, whatever this state knows of that one.
   */
  fresh?: boolean;
  /**
   * The name the terminal had at the last decided prompt, when it was renamed since: at the first prompt
   * after the rename, a conversation the state does not hold whose title is that name or starts with
   * `<that name> · ` follows the new one.
   */
  previousName?: string;
}

export interface TitleDecision {
  state: TitleState;
  /** The title to give the conversation, or null to leave it as it is. */
  emit: string | null;
}

const compose = (name: string, suffix: string): string => (name && suffix ? `${name}${SEPARATOR}${suffix}` : name || suffix);

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * A piece of the title on one line, cut to `max` code points, the ellipsis included, on a grapheme
 * boundary (never inside an emoji sequence or between a letter and its accent). Counting code
 * points keeps a title under what the hook prints (see hook.ts). Control characters, bidi overrides
 * and the characters that show nothing (zero-width, soft hyphen, Hangul fillers, braille blank) are dropped: a prompt can hold a pasted colour
 * sequence, and a name sent through the API a newline, and a title is shown in lists. The joiner
 * and non-joiner (U+200D, U+200C) stay: they are part of emoji and of words in some scripts.
 */
function piece(text: string, max: number): string {
  const line = text
    .replace(/[\t\n\r]/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u115f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\u061c\u2800\u3164\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  let length = 0;
  for (const _ of line) if (++length > max) break;
  if (length <= max) return line;
  // Over the limit: whole graphemes while they fit with the ellipsis, and no look at the rest.
  let kept = '';
  let used = 0;
  for (const { segment } of graphemes.segment(line)) {
    const size = Array.from(segment).length;
    if (used + size > max - 1) break;
    kept += segment;
    used += size;
  }
  return `${kept}…`;
}

/** Whether a terminal's name is nothing once cleaned: such a terminal counts as unnamed. */
export const isBlankName = (name: string): boolean => piece(name, MAX_NAME).replace(/[\u200c\u200d]/g, '').trim() === '';

/** A title of the form `<x> · <y>`, the shape of ours whatever the name was when it was made. */
function looksOurs(title: string): boolean {
  const [head, ...rest] = title.split(SEPARATOR);
  return !!head?.trim() && rest.join(SEPARATOR).trim() !== '';
}

/**
 * The terminal name a title of ours was made under (the part before the separator, cleaned and cut
 * like a name), or null if the title is not of that shape: a terminal opened by resuming such a
 * conversation takes it as its name, so that its titles carry on.
 */
export function titleHead(title: string): string | null {
  if (!looksOurs(title)) return null;
  const head = piece(title.split(SEPARATOR)[0]!, MAX_NAME);
  return isBlankName(head) ? null : head;
}

/**
 * Decides, at a prompt of a terminal whose name the user chose, what title the conversation
 * gets. Pure: the caller keeps the returned state for the next prompt.
 */
export function decideTitle(state: TitleState | null, input: TitleInput): TitleDecision {
  const { conversationId } = input;
  // Compared and composed cleaned, so that what the cleaning removes is no rename.
  const name = piece(input.name, MAX_NAME);
  const current = input.current || undefined;
  // Never a title the conversation has already (Claude Code would only rewrite it), nor an empty one.
  const answer = (next: TitleState): TitleDecision => ({ state: next, emit: !next.title || next.title === current ? null : next.title });

  if (!state || state.conversationId !== conversationId) {
    // /clear keeps the title of the conversation it left: that one is ours to replace, since
    // the prompt that tells the new conversation apart is not the old one's.
    // Only a title of ours is replaced; any other is the user's (a /rename after /clear).
    const prefix = `${name}${SEPARATOR}`;
    // The title a lost terminal rename was to replace is the previous conversation's too.
    // Only while the state is ours: after a user /rename (suffix null) that title is the user's.
    const previous = state !== null && state.suffix !== null && (current === state.title || (state.replaced !== undefined && current === state.replaced));
    // After /clear a title of the form "<x> · <y>" is the previous conversation's, ours under a name
    // the terminal had before a restart; any other is the user's.
    const ours = current !== undefined && (current === name || current.startsWith(prefix) || previous || (input.fresh === true && looksOurs(current)));
    if (current === undefined || (input.fresh ? ours : previous)) {
      const suffix = piece(input.firstPrompt ?? input.prompt, MAX_SUFFIX);
      const next: TitleState = { conversationId, name, suffix, title: compose(name, suffix) };
      // Kept for a lost answer. When it is ours by name, prefix or state, as `replaced`. A title that only
      // looks ours (carried by /clear) may be the user's: it is kept as `carried`, which only resends, and
      // is never taken for ours when its conversation comes back.
      const sure = current !== undefined && (current === name || current.startsWith(prefix) || previous);
      if (current !== undefined && current !== next.title) {
        if (sure) next.replaced = current;
        else next.carried = current;
      }
      return answer(next);
    }
    // A conversation with a title already: resumed, renamed in Claude Code, or titled before
    // the server restarted. Ours only if it follows our pattern, so that a rename can follow.
    // The suffix is cleaned and cut like one we made, so that a later rename composes a title
    // within the bound; the title held stays the raw one, so no loop and no user rename.
    const old = input.previousName === undefined ? undefined : piece(input.previousName, MAX_NAME);
    if (old && old !== name && (current === old || current.startsWith(`${old}${SEPARATOR}`))) {
      const kept = current === old ? '' : piece(current.slice(old.length + SEPARATOR.length), MAX_SUFFIX);
      return answer({ conversationId, name, suffix: kept, title: compose(name, kept), replaced: current });
    }
    const suffix = current === name ? '' : current.startsWith(prefix) ? piece(current.slice(prefix.length), MAX_SUFFIX) : null;
    return { state: { conversationId, name, suffix, title: current }, emit: null };
  }

  // The user renamed the conversation inside Claude Code: it is theirs from now on.
  if (current !== undefined && current !== state.title) {
    // Still the title ours replaced: the answer was lost, so ours goes out again. Limit: a user
    // /rename back to exactly that title cannot be told from a lost answer, and is overwritten
    // (at most MAX_RESENDS times).
    if (((state.replaced !== undefined && current === state.replaced) || (state.carried !== undefined && current === state.carried)) && state.suffix !== null) {
      // A terminal rename starts the count again; otherwise it is bounded like the other resends,
      // and after the cap the state is kept, so that a later real /rename is still the user's.
      const renamed = state.name !== name;
      const resent = renamed ? 0 : state.resent ?? 0;
      if (resent >= MAX_RESENDS) return { state, emit: null };
      return answer({ ...state, name, title: compose(name, state.suffix), resent: renamed ? undefined : resent + 1 });
    }
    return { state: { ...state, suffix: null, title: current }, emit: null };
  }
  // Ours is back: whatever was lost before is not any more.
  if (current !== undefined) state = { ...state, replaced: undefined, carried: undefined, resent: undefined };
  if (state.suffix === null) return { state, emit: null };
  // The terminal was renamed in ShellYard: the title follows, with the same suffix. The old title
  // is the one to expect back if the answer is lost, and is no rename by the user.
  if (state.name !== name) {
    const title = compose(name, state.suffix);
    return answer({ ...state, name, title, replaced: state.title !== title ? state.title : undefined, resent: undefined });
  }
  // The same when no title is reported at all: once set, it is in every later hook input, so it
  // did not land (the hook timed out, the answer was lost) and is sent again, a few times only.
  if (current === undefined && (state.resent ?? 0) < MAX_RESENDS) {
    return answer({ ...state, resent: (state.resent ?? 0) + 1 });
  }
  return { state, emit: null };
}
