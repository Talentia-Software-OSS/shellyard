import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { newlyWaiting } from './attention.js';
import { notify, notifyConnected, notifyError, notifyStuck, viewForSession } from './notify.js';
import { freshErrors, installPageErrorReporting } from './page-errors.js';
import { PageErrorBoundary } from './components/ErrorNotices.js';
import { newlyStuck, spanLabel } from './schedule-text.js';
import { pickSound, playSound, shouldPlay } from './sounds.js';
import type { SessionInfo } from '../shared/types.js';
import { getState, noteDigest, onErrorsChange, onLanEvent, onSchedulesChange, onSessionsChange, refreshSounds, setView, startStore } from './store.js';
import { focusOn, splitForFocus } from './focus.js';
import { detachedIdFrom, isDetached, showDetached, startDetachedRegistry, windowHasFocus } from './detached.js';
import { DetachedWindow } from './components/DetachedWindow.js';
import './theme.css';

// A session's own window (?detached=<id>) shows its terminal and nothing else: the main page
// keeps the notifications and sounds, so they are not raised twice.
const detachedId = detachedIdFrom(location.search);

startStore();
if (!detachedId) {
  startDetachedRegistry();
  watchForNotifications();
}
// Errors nothing in the page caught are written to a report by the server, like its own.
installPageErrorReporting(() => getState().view.kind);

function watchForNotifications(): void {
  // An error while the page is in the background raises a notification that says where its report is.
  onErrorsChange((prev, next) => {
    for (const r of freshErrors(prev, next).slice(0, 3)) notifyError(r, () => undefined, getState().sound);
  });

  // A session that starts waiting while the page is in the background raises a notification.
  onSessionsChange((prev, next) => {
    // In focus, only what blocks a session interrupts; finished ones wait for the digest.
    const { interrupt, digest } = splitForFocus(newlyWaiting(prev, next), focusOn(getState().focus, Date.now()));
    noteDigest(digest.map((s) => s.id));
    // A session whose own window has the focus is in front of the user: neither a notification
    // nor a sound (the main page, which decides, has lost the focus to that window).
    const waiting = interrupt.filter((s) => !windowHasFocus(s.id));
    // A session in a window of its own is shown there, not in the main page.
    const open = (id: string): void => (isDetached(id) ? showDetached(id) : setView(viewForSession(getState().sessions, id)));
    for (const s of waiting) notify(s, () => open(s.id), getState().sound, isDetached(s.id));
    if (waiting.length > 0 && shouldPlay(document.hasFocus(), getState().sound)) void playEventSound(waiting);
  });

  // A device connecting through phone access: the notice in the page has its Disconnect button.
  onLanEvent((e) => notifyConnected(e, () => undefined));

  // A scheduled run that waits on the user too long is reported once, with a reminder.
  onSchedulesChange((prev, next) => {
    for (const { schedule, run } of newlyStuck(prev, next)) {
      // From the server's clock alone: the browser's may be set otherwise.
      const waited = run.blockedSince !== null && run.stuckAt !== null ? spanLabel(run.stuckAt - run.blockedSince) : '';
      const open = (): void => setView(run.sessionId ? { kind: 'single', id: run.sessionId } : { kind: 'schedules' });
      notifyStuck(schedule.name, `The scheduled run has been waiting on you for ${waited}.`, `${schedule.id}-${run.at}`, open, getState().sound);
    }
  });
}

/**
 * Reads the library first, as another tab may have changed a sound, its cut or the settings; but
 * waits for it only briefly, as a late sound is worse than one from the library already held.
 */
async function playEventSound(waiting: SessionInfo[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([refreshSounds(), new Promise((r) => (timer = setTimeout(r, 500)))]);
  clearTimeout(timer);
  const { stories, soundLibrary } = getState();
  await playSound(pickSound(waiting, stories, soundLibrary.settings) ?? null, soundLibrary.sounds);
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <PageErrorBoundary>
        {detachedId ? <DetachedWindow id={detachedId} /> : <App />}
      </PageErrorBoundary>
    </StrictMode>,
  );
}
