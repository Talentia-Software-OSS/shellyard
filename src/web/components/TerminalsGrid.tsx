import { useEffect, useRef, useState } from 'react';
import type { SessionInfo } from '../../shared/types.js';
import { canMarkSeen } from '../../shared/agents.js';
import { api } from '../api.js';
import { ackIfSeen } from '../ack.js';
import { reasonLabel } from '../attention.js';
import { inStory } from '../selectors.js';
import { inState, type ChipState } from '../board.js';
import { setView, useStore, type GridFilters } from '../store.js';
import { Tachometer } from './Cluster.js';
import { ColorDot, Elapsed, SessionActions, StatusBadge, StoryFilter, StorySelect } from './SessionBits.js';
import { BackgroundButton } from './BackgroundEditor.js';
import { WorktreeChip } from './WorktreeChip.js';
import { ChangesBadge } from './ChangesDialog.js';
import { TerminalView } from './TerminalView.js';
import { dragSource, pressOnControl } from './drag-target.js';
import { SESSION_DRAG } from '../drag.js';
import { detach, reattach, showDetached, useDetached } from '../detached.js';

/** What stands in for the terminal of a session shown in a window of its own. */
function DetachedPlaceholder({ session }: { session: SessionInfo }): React.JSX.Element {
  return (
    <div className="detached-placeholder" role="status">
      <strong>{session.name} is open in a window of its own.</strong>
      <span className="detached-actions">
        <button type="button" onClick={() => showDetached(session.id)}>
          Show window
        </button>
        <button type="button" onClick={() => reattach(session.id)}>
          Bring back
        </button>
      </span>
    </div>
  );
}

/** Opens a session in a window of its own; says so when the browser blocked the window. */
export function detachOrWarn(id: string): void {
  if (!detach(id)) window.alert('The browser blocked the new window. Allow pop-ups for this page to open sessions in windows of their own.');
}

/**
 * The terminal of a session; what stands in for it when the session never started, or when it
 * is shown in a window of its own (`inOwnWindow` is that window, which always draws it).
 */
export function SessionBody({ session, autoFocus, onFocusChange, inOwnWindow }: { session: SessionInfo; autoFocus?: boolean; onFocusChange?: (focused: boolean) => void; inOwnWindow?: boolean }): React.JSX.Element {
  const detached = useDetached();
  const isFocused = useRef(false);
  // A session that finishes under the user's eyes (its terminal focused, the page in front) is seen at once.
  useEffect(() => {
    if (isFocused.current && document.hasFocus()) ackIfSeen(session.id);
  }, [session.id, session.status, session.reason]);
  if (!inOwnWindow && detached.has(session.id)) return <DetachedPlaceholder session={session} />;
  if (session.error) {
    return (
      <div className="session-error" role="alert">
        <strong>This session could not start.</strong>
        <span>{session.error}</span>
        <ExitedBar session={session} />
      </div>
    );
  }
  // Focusing the terminal is looking at the session: it is seen, here and in its own window.
  const focusChange = (focused: boolean): void => {
    isFocused.current = focused;
    if (focused) ackIfSeen(session.id);
    onFocusChange?.(focused);
  };
  return (
    <>
      <TerminalView sessionId={session.id} autoFocus={autoFocus} onFocusChange={focusChange} background={session.background} font={session.font} size={{ cols: session.cols, rows: session.rows }} kind={session.kind} />
      {session.status === 'exited' && <ExitedBar session={session} />}
    </>
  );
}

/**
 * Under the terminal of a session whose program ended (an agent left with /exit, a shell
 * closed): carry on in the same place, with the same command or with a shell.
 */
function ExitedBar({ session }: { session: SessionInfo }): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const restart = (shell: boolean): void => {
    setBusy(true);
    api
      .restartSession(session.id, shell)
      .catch((e: unknown) => window.alert((e as Error).message))
      .finally(() => setBusy(false));
  };
  const what = session.error ? '' : `${session.name} has ended${session.exitCode !== null ? ` (exit code ${session.exitCode})` : ''}.`;
  return (
    <div className="exited-bar" role="status">
      <span>{what}</span>
      <button type="button" disabled={busy} onClick={() => restart(false)} title={session.kind === 'shell' ? 'Run the same command again here' : 'Run the same command again here, in a new conversation'}>
        Start again
      </button>
      {session.kind !== 'shell' && (
        <button type="button" disabled={busy} onClick={() => restart(true)} title="Open a shell in the same folder, in this same place">
          Open a shell here
        </button>
      )}
    </div>
  );
}

/**
 * The whole header of a terminal is its handle (its name alone is too small a target once it is
 * shortened), except its buttons, lists and inputs, which keep their own use of the mouse. It is
 * decided on the press: `dragstart` is dispatched on the header itself, never on the control
 * under the pointer, and a draggable header would also take a slider's or a text field's drag.
 */
function headerDragSource(id: string): ReturnType<typeof dragSource> & { onPointerDownCapture: (e: React.PointerEvent<HTMLElement>) => void } {
  return {
    ...dragSource(SESSION_DRAG, id),
    onPointerDownCapture: (e) => {
      e.currentTarget.draggable = !pressOnControl(e.target);
    },
  };
}


/**
 * The header of a terminal. `inOwnWindow` is the header of a detached session's window: it has no
 * Pop out button and it is not dragged, and "_" brings the session back instead.
 */
export function TileHeader({ session, children, inOwnWindow }: { session: SessionInfo; children?: React.ReactNode; inOwnWindow?: boolean }): React.JSX.Element {
  const detached = useDetached().has(session.id);
  return (
    <header
      className={inOwnWindow ? 'tile-header' : 'tile-header drag-handle'}
      style={{ borderTopColor: session.color }}
      title={inOwnWindow ? undefined : 'Drag to an area, or out of the window to open it in a window of its own'}
      {...(inOwnWindow ? {} : headerDragSource(session.id))}
    >
      <ColorDot color={session.color} />
      <span className="session-name">{session.name}</span>
      {session.model && <span className="model">{session.model}</span>}
      <WorktreeChip session={session} />
      <ChangesBadge session={session} />
      {session.status !== 'exited' && <Tachometer sessionId={session.id} />}
      <StatusBadge session={session} />
      {session.status === 'exited' && session.exitCode !== null && <span className="hint">exit code {session.exitCode}</span>}
      <span className="spacer" />
      {children}
      <StorySelect session={session} />
      <BackgroundButton session={session} />
      {!inOwnWindow && !detached && (
        <button type="button" className="pop-out" title="Open in a window of its own (or drag the header out of the window)" aria-label={`Open ${session.name} in a window of its own`} onClick={() => detachOrWarn(session.id)}>
          ⧉<span className="label"> Pop out</span>
        </button>
      )}
      <SessionActions session={session} onMinimize={inOwnWindow ? undefined : () => setView({ kind: 'board' })} />
    </header>
  );
}

const STATE_NAMES: Record<ChipState, string> = { needs: 'waiting for you', finished: 'finished', working: 'working', idle: 'idle' };

/** Leaving a terminal lets go of it a moment later: focus moves on mouse-down, before the click lands. */
const RELEASE_DELAY_MS = 400;

/**
 * Every session side by side, or only those of one story, or only those in one state. The
 * terminal being typed in stays until focus leaves it, even once its state is no longer the one
 * shown: typing makes a shell print, and it would vanish from under the keyboard.
 */
export function TerminalsGrid({ storyFilter, stateFilter }: GridFilters): React.JSX.Element {
  const { sessions, stories, loaded, steady } = useStore();
  const [held, setHeld] = useState<string | null>(null);
  const release = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(release.current), []);
  // Another filter is another choice of terminals: the one held is held no longer.
  useEffect(() => setHeld(null), [storyFilter, stateFilter]);
  const onFocusChange = (id: string, focused: boolean): void => {
    clearTimeout(release.current);
    if (focused) setHeld(id);
    else release.current = setTimeout(() => setHeld((current) => (current === id ? null : current)), RELEASE_DELAY_MS);
  };
  const ofStory = inStory(sessions, storyFilter, stories);
  const inFilter = new Set(inState(ofStory, steady, stateFilter).map((s) => s.id));
  const shown = ofStory.filter((s) => inFilter.has(s.id) || s.id === held);
  return (
    <div className="grid-view">
      <div className="view-tools">
        <StoryFilter value={storyFilter} onChange={(v) => setView({ kind: 'grid', storyFilter: v, stateFilter })} />
        {stateFilter !== undefined && (
          <span className="state-filter">
            Only the terminals {STATE_NAMES[stateFilter]}
            <button type="button" onClick={() => setView({ kind: 'grid', storyFilter })}>
              Show all
            </button>
          </span>
        )}
      </div>
      {loaded && shown.length === 0 ? (
        <p className="empty">
          {sessions.length === 0
            ? 'No sessions are open. Start one from the sidebar.'
            : ofStory.length === 0
              ? 'This area has no sessions. Start one with the + beside its name.'
              : `No terminal is ${STATE_NAMES[stateFilter!]} right now.`}
        </p>
      ) : (
        <div className="grid">
          {shown.map((s) => (
            <section key={s.id} className="tile">
              <TileHeader session={s}>
                <button type="button" className="icon" title="Maximise" aria-label={`Maximise ${s.name}`} onClick={() => setView({ kind: 'single', id: s.id, grid: { storyFilter, stateFilter } })}>
                  ⤢
                </button>
              </TileHeader>
              <SessionBody session={s} onFocusChange={(f) => onFocusChange(s.id, f)} />
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

/** One session filling the main area; `grid` is the grid to go back to. */
export function SingleTerminal({ id, grid }: { id: string; grid?: GridFilters }): React.JSX.Element {
  const { sessions } = useStore();
  const session = sessions.find((s) => s.id === id);
  if (!session) return <p className="empty">This session no longer exists.</p>;
  return (
    <section className="tile single">
      <TileHeader session={session}>
        <span className="hint">
          {reasonLabel(session)} <Elapsed since={session.statusSince} />
        </span>
        {canMarkSeen(session) && (
          <button type="button" onClick={() => void api.ackSession(session.id).catch(() => undefined)}>
            Mark as seen
          </button>
        )}
        <button type="button" onClick={() => setView({ kind: 'grid', ...grid })}>
          Back to grid
        </button>
      </TileHeader>
      <SessionBody session={session} autoFocus />
    </section>
  );
}
