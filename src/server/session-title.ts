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
   * The title this one replaced, carried over by /clear, until ours is seen reported back: if it
   * is reported again, the answer was lost and ours is sent again.
   */
  replaced?: string;
}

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
}

export interface TitleDecision {
  state: TitleState;
  /** The title to give the conversation, or null to leave it as it is. */
  emit: string | null;
}

const compose = (name: string, suffix: string): string => (name && suffix ? `${name}${SEPARATOR}${suffix}` : name || suffix);

/**
 * A piece of the title on one line, cut to `max` characters (counted by code point, not by UTF-16
 * unit). Control characters and bidi overrides are dropped: a prompt can hold a pasted colour
 * sequence, and a name sent through the API a newline, and a title is shown in lists.
 */
function piece(text: string, max: number): string {
  const line = text
    .replace(/[\t\n\r]/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : line;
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
    const ours = current !== undefined && (current === name || current.startsWith(prefix) || (state !== null && current === state.title));
    if (current === undefined || (input.fresh ? ours : state !== null && current === state.title)) {
      const suffix = piece(input.firstPrompt ?? input.prompt, MAX_SUFFIX);
      const next: TitleState = { conversationId, name, suffix, title: compose(name, suffix) };
      if (current !== undefined && current !== next.title) next.replaced = current;
      return answer(next);
    }
    // A conversation with a title already: resumed, renamed in Claude Code, or titled before
    // the server restarted. Ours only if it follows our pattern, so that a rename can follow.
    const suffix = current === name ? '' : current.startsWith(prefix) ? current.slice(prefix.length) : null;
    return { state: { conversationId, name, suffix, title: current }, emit: null };
  }

  // The user renamed the conversation inside Claude Code: it is theirs from now on.
  if (current !== undefined && current !== state.title) {
    // Still the title ours replaced: the answer was lost, so ours goes out again.
    if (state.replaced !== undefined && current === state.replaced && state.suffix !== null) {
      return answer({ ...state, name, title: compose(name, state.suffix) });
    }
    return { state: { ...state, suffix: null, title: current }, emit: null };
  }
  if (state.replaced !== undefined && current === state.title) state = { ...state, replaced: undefined };
  // The terminal was renamed in ShellYard: the title follows, with the same suffix.
  // The same when no title is reported at all: once set, it is in every later hook input, so it
  // did not land (the hook timed out, the answer was lost) and is sent again.
  if (state.suffix !== null && (state.name !== name || current === undefined)) {
    return answer({ ...state, name, title: compose(name, state.suffix) });
  }
  return { state, emit: null };
}
