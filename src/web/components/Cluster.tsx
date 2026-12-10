import { Fragment, useEffect, useState } from 'react';
import { stateCounts, type ChipState } from '../board.js';
import { accountFor, limitDisplay, limitsProvider, revLevel, zoneOf } from '../gauges.js';
import { inStory } from '../selectors.js';
import { setView, useStore } from '../store.js';
import { Dial } from './Dial.js';
import { GlyphMark } from './StatusGlyph.js';

/** The current time, refreshed often enough for countdowns shown to the minute. */
export function useNow(everyMs = 10_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** A small rev counter: how much a session's terminal is printing right now. */
export function Tachometer({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const { activity, effects } = useStore();
  if (effects === 'off') return null;
  const level = revLevel(activity[sessionId] ?? 0);
  const angle = -90 + level * 180;
  return (
    <svg className="tacho" width="26" height="16" viewBox="0 0 40 24" aria-hidden="true">
      <path className="tacho-arc" d="M 4 21 A 16 16 0 0 1 36 21" />
      <path className="tacho-red" d="M 31.3 9.7 A 16 16 0 0 1 36 21" />
      <line className={effects === 'full' ? 'tacho-needle tacho-needle-live' : 'tacho-needle'} x1="20" y1="21" x2="20" y2="7" style={{ transform: `rotate(${angle}deg)` }} />
    </svg>
  );
}

/**
 * The limits of the provider that reports some, as the account in view has them (Claude's plan,
 * named as Claude Code's /usage names them: the week, then the current session with the time it
 * resets, on the yellow face). Which of the two shows is a choice in the settings. The account
 * is the one of the session looked at, else the one read last: two accounts are never mixed.
 * Only the limits every session is held to are here, never an optional one (Fable's). Opens usage.
 */
function Limits(): React.JSX.Element | null {
  const { usage, effects, view, barLimits, sessions, lastSessionId } = useStore();
  const now = useNow();
  const provider = limitsProvider(usage, now);
  // The session in view, else the one opened last while it is still there.
  const sessionId = view.kind === 'single' ? view.id : lastSessionId && sessions.some((s) => s.id === lastSessionId) ? lastSessionId : null;
  // A provider with accounts shows the one in view (none: no reading yet); another has its own limits.
  const account = provider.accounts.length > 0 || Object.keys(provider.sessionAccounts).length > 0 ? accountFor(provider, sessionId) : null;
  const held = account ? account.limits : provider.accounts.length > 0 ? [] : provider.limits;
  const readAt = account ? account.readAt : provider.accounts.length > 0 ? null : provider.limitsReadAt;
  // What the provider declares, each with the reading the account has of it (none: no data).
  const declared = provider.limits.filter((l) => !l.optional);
  if (declared.length === 0) return null;
  const limits = declared
    .map((l) => ({ ...l, reading: held.find((h) => h.key === l.key)?.reading ?? null }))
    .filter((l) => (l.hero ? barLimits !== 'week' : barLimits !== 'session'))
    .map((l) => ({ ...l, d: limitDisplay(l.reading, readAt, now) }));
  const text = (d: (typeof limits)[number]['d']): string => (d.state === 'ok' ? `${d.pct}%` : 'no data');
  const age = limits.find((l) => l.d.age)?.d.age;
  const many = provider.accounts.length > 1;
  const readings = [...limits]
    .sort((a, b) => Number(b.hero) - Number(a.hero))
    .map((l) =>
      l.d.state === 'ok'
        ? `${l.label} ${l.d.pct}%, resets ${l.hero ? 'at ' : ''}${l.d.resetsAt}${l.hero ? ` (in ${l.d.resetsIn})` : ''}.`
        : `${l.label}: no reading.`,
    );
  const title = limits.some((l) => l.d.state === 'ok') || account
    ? [many && account ? `${account.label}.` : '', ...readings, age ? `Read ${age}.` : '', 'Open usage'].filter(Boolean).join(' ')
    : `${provider.label} limits: no reading yet. Open usage`;
  return (
    <button
      type="button"
      className={limits.some((l) => l.d.state === 'ok') ? 'cluster-limits' : 'cluster-limits stale'}
      title={title}
      aria-label={title}
      onClick={() => setView({ kind: 'usage' })}
    >
      <span className="cluster-dials">
        {many && account && <span className="cluster-account">{account.label}</span>}
        {limits.map((l) => (
          <Fragment key={l.key}>
            {effects !== 'off' && <Dial compact hero={l.hero} size={30} pct={l.d.pct} dead={l.d.state !== 'ok'} zone={zoneOf(l.d.pct)} label={l.label} valueText={text(l.d)} />}
            <span className={`cluster-reading zone-text-${l.d.state === 'ok' ? zoneOf(l.d.pct) : 'none'}`}>
              <span className="cluster-caption">{l.short}</span>
              <span className="cluster-figure">
                {text(l.d)}
                {l.hero && l.d.state === 'ok' && <span className="cluster-reset"> · {l.d.resetsAt}</span>}
              </span>
            </span>
          </Fragment>
        ))}
      </span>
    </button>
  );
}

/** `queue`: the chip opens the answer queue rather than the terminals narrowed to its state. */
const CHIPS: Array<{ glyph: ChipState; one: string; many: string; always: boolean; queue: boolean }> = [
  { glyph: 'needs', one: 'needs you', many: 'need you', always: true, queue: true },
  { glyph: 'finished', one: 'finished', many: 'finished', always: false, queue: true },
  { glyph: 'working', one: 'working', many: 'working', always: true, queue: false },
  { glyph: 'idle', one: 'idle', many: 'idle', always: true, queue: false },
];

/**
 * How many sessions are in each state, in the area the view is narrowed to. "Need you" and
 * "finished" open the answer queue; "working" and "idle" show only those terminals, and the
 * chip of the state shown is pressed: pressing it again shows them all. "Finished" only when
 * there are some.
 */
function StatusChips(): React.JSX.Element {
  const { sessions, stories, steady, view } = useStore();
  const storyFilter = view.kind === 'grid' || view.kind === 'attention' ? view.storyFilter : undefined;
  const counts = stateCounts(inStory(sessions, storyFilter, stories), steady);
  const current = view.kind === 'grid' ? view.stateFilter : undefined;
  return (
    <ul className="chips" aria-label="Sessions by state">
      {CHIPS.filter((c) => c.always || counts[c.glyph] > 0 || current === c.glyph).map((c) => {
        const n = counts[c.glyph];
        const label = `${n} ${n === 1 ? c.one : c.many}`;
        const pressed = !c.queue && current === c.glyph;
        const title = c.queue ? 'Open the answer queue' : pressed ? 'Show all terminals' : `Show only the terminals that are ${c.many}`;
        return (
          <li key={c.glyph}>
            <button
              type="button"
              className={`chip chip-${c.glyph}${n > 0 ? ' chip-lit' : ''}${pressed ? ' chip-pressed' : ''}`}
              aria-pressed={c.queue ? undefined : pressed}
              title={title}
              onClick={() => setView(c.queue ? { kind: 'attention', storyFilter } : { kind: 'grid', storyFilter, stateFilter: pressed ? undefined : c.glyph })}
            >
              <GlyphMark glyph={c.glyph} size={12} />
              {label}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The instruments in the header, present on every view: plan limits and sessions by state. */
export function Cluster(): React.JSX.Element {
  return (
    <div className="cluster">
      <Limits />
      <StatusChips />
    </div>
  );
}
