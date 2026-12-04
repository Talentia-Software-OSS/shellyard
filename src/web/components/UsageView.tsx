import { useState } from 'react';
import type { UsageLine, UsagePeriod, UsageSummary } from '../../shared/types.js';
import { fableShare, isFable, shareLabel } from '../fable.js';
import { formatTokens, formatUsd, limitDisplay, zoneOf, type LimitDisplay } from '../gauges.js';
import { modelLabel } from '../session-text.js';
import { useStore } from '../store.js';
import { breakdownFor, hasBothPlaces, type Where } from '../usage-where.js';
import { useNow } from './Cluster.js';
import { Dial } from './Dial.js';
import { FlowCards } from './FlowCards.js';
import { Odometer } from './Odometer.js';

type PeriodKey = 'today' | 'week' | 'month';
const PERIODS: Array<{ key: PeriodKey; label: string }> = [
  { key: 'today', label: 'Today' },
  { key: 'week', label: '7 days' },
  { key: 'month', label: '30 days' },
];
/** Where Claude Code ran. WSL exists on Windows only, so the machine itself is Windows there. */
const PLACES: Array<{ key: Where; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'host', label: 'Windows' },
  { key: 'wsl', label: 'WSL' },
];

function limitNote(d: LimitDisplay): string {
  if (d.state === 'no-data') return 'No reading yet. It arrives when a Claude Code session started here answers a prompt.';
  if (d.state === 'expired') return `This limit has reset since the last reading (${d.age}). Waiting for a new one.`;
  return `Resets in ${d.resetsIn}. Read ${d.age}.`;
}

function LimitDial({ label, d, hero }: { label: string; d: LimitDisplay; hero?: boolean }): React.JSX.Element {
  return (
    <figure className="usage-dial">
      <Dial size={hero ? 250 : 200} hero={hero} pct={d.pct} dead={d.state !== 'ok'} zone={zoneOf(d.pct)} label={label} valueText={d.state === 'ok' ? `${d.pct}%` : 'no data'} />
      <figcaption>{limitNote(d)}</figcaption>
    </figure>
  );
}

function Table({ caption, lines, tokens }: { caption: string; lines: UsageLine[]; tokens: boolean }): React.JSX.Element {
  return (
    <table className="usage-table">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">{tokens ? 'Model' : 'Area'}</th>
          {tokens && <th scope="col" className="num">Tokens in</th>}
          {tokens && <th scope="col" className="num">Tokens out</th>}
          <th scope="col" className="num">Cost (est.)</th>
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => (
          <tr key={l.key}>
            <th scope="row">{l.label}</th>
            {tokens && <td className="num">{formatTokens(l.tokensIn)}</td>}
            {tokens && <td className="num">{formatTokens(l.tokensOut)}</td>}
            <td className="num">{formatUsd(l.costUsd)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ShareMeter({ label, share }: { label: string; share: number }): React.JSX.Element {
  const text = shareLabel(share);
  return (
    <div className="fable-meter">
      <span className="fable-meter-label">{label}</span>
      {/* The bar is decoration; the percentage beside it is the reading. */}
      <span className="fable-meter-track" aria-hidden="true">
        <span className="fable-meter-fill" style={{ width: `${Math.max(share > 0 ? 2 : 0, Math.round(share * 100))}%` }} />
      </span>
      <span className="fable-meter-value">{text}</span>
    </div>
  );
}

/**
 * Fable on its own: its weekly limit when Claude Code reports one, and its part of the period's
 * spending. Fable has a weekly allowance of its own on Claude plans, so a week heavy on Fable
 * can run out of it while the all-models limit still looks comfortable. Only here, never in the
 * top bar, which keeps to the two limits every session is held to.
 */
function FablePanel({ period, periodLabel, any, limit: reading }: { period: UsagePeriod; periodLabel: string; any: boolean; limit: LimitDisplay | null }): React.JSX.Element | null {
  // A limit is shown, and spoken of, only while Claude Code reports one: without a reading in
  // force there is no Fable limit to show, not an empty dial.
  const limit = reading?.state === 'ok' ? reading : null;
  // Nothing to say: no Fable use in the last 30 days and no limit. Say nothing.
  if (!any && !limit) return null;
  const share = fableShare(period);
  return (
    <section className="fable" aria-labelledby="fable-title">
      <header className="section-head">
        <h2 id="fable-title" className="section-name">
          Fable
        </h2>
        <span className="hint">{limit ? `a weekly limit of its own · ${periodLabel.toLowerCase()}` : periodLabel.toLowerCase()}</span>
      </header>
      <div className={limit ? 'fable-body with-limit' : 'fable-body'}>
        {limit && (
          <figure className="fable-limit">
            <Dial size={150} pct={limit.pct} zone={zoneOf(limit.pct)} label="Fable weekly" valueText={`${limit.pct}%`} />
            <figcaption>{limitNote(limit)}</figcaption>
          </figure>
        )}
        {share ? (
          <div className="fable-spend">
            <div className="fable-figure">
              <span className="flow-value">{formatUsd(share.costUsd)}</span>
              <span className="fable-figure-note">
                estimated, of {formatUsd(period.costUsd)} · {formatTokens(share.tokensIn)} in, {formatTokens(share.tokensOut)} out
              </span>
            </div>
            <ShareMeter label="Cost" share={share.costShare} />
            <ShareMeter label="Tokens" share={share.tokenShare} />
            <ul className="fable-models" aria-label="Fable models used">
              {share.models.map((m) => (
                <li key={m.key}>
                  {modelLabel(m.label) ?? m.label} <span className="fable-model-cost">{formatUsd(m.costUsd)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="fable-none">No Fable use in this period.</p>
        )}
      </div>
    </section>
  );
}

const EMPTY: UsageSummary = {
  limits: { fiveHour: null, sevenDay: null, readAt: null },
  today: { costUsd: 0, byModel: [], byStory: [] },
  week: { costUsd: 0, byModel: [], byStory: [] },
  month: { costUsd: 0, byModel: [], byStory: [] },
};

/** Plan limits as dials, and what the sessions started here have cost, by model and by story. */
export function UsageView(): React.JSX.Element {
  const { usage } = useStore();
  const now = useNow();
  const [period, setPeriod] = useState<PeriodKey>('today');
  const u = usage ?? EMPTY;
  const five = limitDisplay(u.limits.fiveHour, u.limits.readAt, now);
  const seven = limitDisplay(u.limits.sevenDay, u.limits.readAt, now);
  const p: UsagePeriod = u[period];
  const periodLabel = PERIODS.find((x) => x.key === period)?.label ?? '';
  // Offered only when both Windows and WSL have something in the last 30 days; with one alone
  // there is nothing to choose between, and the tables show everything.
  const [chosen, setWhere] = useState<Where>('all');
  const places = hasBothPlaces(u.month);
  const where: Where = places ? chosen : 'all';
  const shown = breakdownFor(p, where);
  const placeLabel = PLACES.find((x) => x.key === where)?.label ?? '';

  return (
    <div className="usage">
      <section className="usage-dials" aria-label="Plan limits">
        <LimitDial label="Weekly limit" d={seven} />
        <LimitDial label="5-hour limit" d={five} hero />
        <figure className="usage-dial trip">
          <div className="trip-panel">
            <span className="trip-caption">Today, estimated</span>
            <span className="trip-figure">{usage ? <Odometer text={formatUsd(u.today.costUsd)} /> : <span className="trip-none">no data</span>}</span>
          </div>
          <figcaption>
            What Claude Code use on this machine today would cost at API prices, as estimated by Claude Code. Sessions running here are
            counted as they go; sessions in other windows are added when they end. On a subscription you are not billed this.
          </figcaption>
        </figure>
      </section>

      <FlowCards />

      <section className="usage-breakdown" aria-label="Cost breakdown">
        <div className="usage-tools">
          <div className="segmented" role="group" aria-label="Period">
            {PERIODS.map((x) => (
              <button key={x.key} type="button" className={x.key === period ? 'active' : undefined} aria-pressed={x.key === period} onClick={() => setPeriod(x.key)}>
                {x.label}
              </button>
            ))}
          </div>
          {usage && (
            <span className="usage-total">
              {periodLabel}: <strong>{formatUsd(p.costUsd)}</strong> estimated
            </span>
          )}
        </div>

        <FablePanel period={p} periodLabel={periodLabel} any={u.month.byModel.some(isFable)} limit={u.limits.fable ? limitDisplay(u.limits.fable, u.limits.readAt, now) : null} />

        {places && (
          <div className="usage-places">
            <span className="usage-places-label" id="usage-places-label">
              Claude Code running in
            </span>
            <div className="segmented with-amounts" role="group" aria-labelledby="usage-places-label">
              {PLACES.map((x) => (
                <button key={x.key} type="button" className={x.key === where ? 'active' : undefined} aria-pressed={x.key === where} onClick={() => setWhere(x.key)}>
                  {x.label} <span className="segmented-amount">{formatUsd(breakdownFor(p, x.key).costUsd)}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {shown.byModel.length === 0 ? (
          <p className="empty">
            {where === 'all'
              ? 'Nothing recorded for this period. Costs are read from the conversations Claude Code saves on this machine; on the first start that reading takes a moment.'
              : `Nothing recorded for ${placeLabel} in this period.`}
          </p>
        ) : (
          <div className="usage-tables">
            <Table caption="By model (cost goes to the model in use when it was reported)" lines={shown.byModel} tokens />
            <Table caption="By area" lines={shown.byStory} tokens={false} />
          </div>
        )}
      </section>
    </div>
  );
}
