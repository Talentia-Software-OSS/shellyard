import { useState } from 'react';
import type { AccountLimits, CombinedPeriod, ProviderUsage, UsageLine, UsagePeriod, UsageSummary } from '../../shared/types.js';
import { fableShare, isFable, shareLabel } from '../fable.js';
import { PENDING_PROVIDER, accountFor, formatCost, formatTokens, formatUsd, limitDisplay, zoneOf, type LimitDisplay } from '../gauges.js';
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
const ALL = 'all';
/** Where a tool ran. WSL exists on Windows only, so the machine itself is Windows there. */
const PLACES: Array<{ key: Where; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'host', label: 'Windows' },
  { key: 'wsl', label: 'WSL' },
];

function limitNote(d: LimitDisplay, provider: string): string {
  if (d.state === 'no-data') return `No reading yet. It arrives when a ${provider} session started here answers a prompt.`;
  if (d.state === 'expired') return `This limit has reset since the last reading (${d.age}). Waiting for a new one.`;
  return `Resets at ${d.resetsAt}, in ${d.resetsIn}. Read ${d.age}.`;
}

function LimitDial({ label, d, hero, provider }: { label: string; d: LimitDisplay; hero: boolean; provider: string }): React.JSX.Element {
  return (
    <figure className="usage-dial">
      <Dial size={hero ? 250 : 200} hero={hero} pct={d.pct} dead={d.state !== 'ok'} zone={zoneOf(d.pct)} label={label} valueText={d.state === 'ok' ? `${d.pct}%` : 'no data'} />
      <figcaption>{limitNote(d, provider)}</figcaption>
    </figure>
  );
}

function Table({ caption, head, lines, tokens, cost }: { caption: string; head: string; lines: UsageLine[]; tokens: boolean; cost: boolean }): React.JSX.Element {
  return (
    <table className="usage-table">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">{head}</th>
          {tokens && <th scope="col" className="num">Tokens in</th>}
          {tokens && <th scope="col" className="num">Tokens out</th>}
          {cost && <th scope="col" className="num">Cost (est.)</th>}
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => (
          <tr key={l.key}>
            <th scope="row">{l.label}</th>
            {tokens && <td className="num">{formatTokens(l.tokensIn)}</td>}
            {tokens && <td className="num">{formatTokens(l.tokensOut)}</td>}
            {cost && <td className="num">{formatCost(l.costUsd)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Periods({ period, onPick, total }: { period: PeriodKey; onPick: (p: PeriodKey) => void; total: React.ReactNode }): React.JSX.Element {
  return (
    <div className="usage-tools">
      <div className="segmented" role="group" aria-label="Period">
        {PERIODS.map((x) => (
          <button key={x.key} type="button" className={x.key === period ? 'active' : undefined} aria-pressed={x.key === period} onClick={() => onPick(x.key)}>
            {x.label}
          </button>
        ))}
      </div>
      {total}
    </div>
  );
}

const periodLabel = (p: PeriodKey): string => PERIODS.find((x) => x.key === p)?.label ?? '';
const tokensText = (tin: number, tout: number): string => `${formatTokens(tin)} in, ${formatTokens(tout)} out`;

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
function FablePanel({ period, periodLabel: label, any, limit: reading, provider }: { period: UsagePeriod; periodLabel: string; any: boolean; limit: LimitDisplay | null; provider: string }): React.JSX.Element | null {
  // A limit is shown, and spoken of, only while the tool reports one: without a reading in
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
        <span className="hint">{limit ? `a weekly limit of its own · ${label.toLowerCase()}` : label.toLowerCase()}</span>
      </header>
      <div className={limit ? 'fable-body with-limit' : 'fable-body'}>
        {limit && (
          <figure className="fable-limit">
            <Dial size={150} pct={limit.pct} zone={zoneOf(limit.pct)} label="Fable weekly" valueText={`${limit.pct}%`} />
            <figcaption>{limitNote(limit, provider)}</figcaption>
          </figure>
        )}
        {share ? (
          <div className="fable-spend">
            <div className="fable-figure">
              <span className="flow-value">{formatUsd(share.costUsd)}</span>
              <span className="fable-figure-note">
                estimated, of {formatCost(period.costUsd)} · {formatTokens(share.tokensIn)} in, {formatTokens(share.tokensOut)} out
              </span>
            </div>
            <ShareMeter label="Cost" share={share.costShare} />
            <ShareMeter label="Tokens" share={share.tokenShare} />
            <ul className="fable-models" aria-label="Fable models used">
              {share.models.map((m) => (
                <li key={m.key}>
                  {modelLabel(m.label) ?? m.label} <span className="fable-model-cost">{formatCost(m.costUsd)}</span>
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

/**
 * One account's limits, named as the tool names them. With several accounts each has its row,
 * under its name: their readings are never put together.
 */
function AccountDials({ p, account, now, named }: { p: ProviderUsage; account: AccountLimits | null; now: number; named: boolean }): React.JSX.Element {
  const held = account ? account.limits : account === null && p.accounts.length === 0 ? p.limits : [];
  const readAt = account ? account.readAt : p.accounts.length === 0 ? p.limitsReadAt : null;
  return (
    <div className="usage-account">
      {named && account && <h2 className="section-name usage-account-name">{account.label}</h2>}
      <div className="usage-account-dials">
        {p.limits
          .filter((l) => !l.optional)
          .map((l) => (
            <LimitDial key={l.key} label={l.label} d={limitDisplay(held.find((h) => h.key === l.key)?.reading ?? null, readAt, now)} hero={l.hero} provider={p.label} />
          ))}
      </div>
    </div>
  );
}

/** One provider: its own limits as dials, and what it reported, by model and by area. */
function ProviderPanel({ p, loaded }: { p: ProviderUsage; loaded: boolean }): React.JSX.Element {
  const now = useNow();
  const { lastSessionId } = useStore();
  const [period, setPeriod] = useState<PeriodKey>('today');
  const shown = p[period];
  // The account of the session looked at last comes first; the others follow it. Its Fable limit
  // is the one the Fable panel shows.
  const first = accountFor(p, lastSessionId) ?? p.accounts[0] ?? null;
  const accounts = first ? [first, ...p.accounts.filter((a) => a.key !== first.key)] : [null];
  // Named whenever another account is in use, even one with no reading yet.
  const fableReading = first?.limits.find((l) => l.key === 'fable')?.reading ?? null;
  const named = accounts.length > 1 || Object.values(p.sessionAccounts).some((k) => k !== first?.key);
  // Offered only when both the machine itself and WSL have something in the last 30 days; with
  // one alone there is nothing to choose between, and the tables show everything.
  const [chosen, setWhere] = useState<Where>('all');
  const places = hasBothPlaces(p.month);
  const where: Where = places ? chosen : 'all';
  const inPlace = breakdownFor(shown, where);
  const placeLabel = PLACES.find((x) => x.key === where)?.label ?? '';
  return (
    <>
      <section className="usage-dials" aria-label={`${p.label} limits`}>
        <div className="usage-accounts">
          {accounts.map((a) => (
            <AccountDials key={a?.key ?? 'none'} p={p} account={a} now={now} named={named} />
          ))}
        </div>
        <figure className="usage-dial trip">
          <div className="trip-panel">
            <span className="trip-caption">{p.reportsCost ? 'Today, estimated' : 'Today, tokens'}</span>
            <span className="trip-figure">
              {!loaded ? (
                <span className="trip-none">no data</span>
              ) : p.reportsCost ? (
                <Odometer text={formatCost(p.today.costUsd)} />
              ) : (
                <Odometer text={formatTokens(p.today.tokensIn + p.today.tokensOut)} />
              )}
            </span>
          </div>
          <figcaption>
            {p.about}
            {!p.reportsCost && ` ${p.label} reports no cost.`}
          </figcaption>
        </figure>
      </section>

      <FlowCards />

      <section className="usage-breakdown" aria-label={`${p.label} breakdown`}>
        <Periods
          period={period}
          onPick={setPeriod}
          total={
            loaded && (
              <span className="usage-total">
                {periodLabel(period)}: <strong>{p.reportsCost ? formatCost(shown.costUsd) : tokensText(shown.tokensIn, shown.tokensOut)}</strong>
                {p.reportsCost ? ' estimated' : ' tokens'}
              </span>
            )
          }
        />
        {loaded && (
          <FablePanel
            period={shown}
            periodLabel={periodLabel(period)}
            any={p.month.byModel.some(isFable)}
            limit={fableReading ? limitDisplay(fableReading, first?.readAt ?? null, now) : null}
            provider={p.label}
          />
        )}

        {places && (
          <div className="usage-places">
            <span className="usage-places-label" id="usage-places-label">
              {p.label} running in
            </span>
            <div className="segmented with-amounts" role="group" aria-labelledby="usage-places-label">
              {PLACES.map((x) => (
                <button key={x.key} type="button" className={x.key === where ? 'active' : undefined} aria-pressed={x.key === where} onClick={() => setWhere(x.key)}>
                  {x.label} <span className="segmented-amount">{formatCost(breakdownFor(shown, x.key).costUsd)}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {inPlace.byModel.length === 0 ? (
          <p className="empty">
            {where === 'all'
              ? `Nothing recorded for ${p.label} in this period. On the first start, reading what it saved on this machine takes a moment.`
              : `Nothing recorded for ${placeLabel} in this period.`}
          </p>
        ) : (
          <div className="usage-tables">
            <Table caption="By model (usage goes to the model in use when it was reported)" head="Model" lines={inPlace.byModel} tokens cost={p.reportsCost} />
            <Table caption="By area" head="Area" lines={inPlace.byStory} tokens={!p.reportsCost} cost={p.reportsCost} />
          </div>
        )}
      </section>
    </>
  );
}

function scopeNote(u: UsageSummary): string {
  const { scope, costScope } = u.all;
  const list = (names: string[]): string => names.join(', ');
  const tokens = `Tokens of ${list(scope)}.`;
  if (costScope.length === 0) return `${tokens} None of them reports a cost. Limits are per tool, on its own tab.`;
  const none = scope.filter((s) => !costScope.includes(s));
  const cost = none.length === 0 ? `Cost of ${list(costScope)}.` : `Cost of ${list(costScope)} only; ${list(none)} reports none.`;
  return `${tokens} ${cost} Limits are per tool, on its own tab.`;
}

/** Every tool seen, totalled only where the figures compare. */
function AllPanel({ u }: { u: UsageSummary }): React.JSX.Element {
  const [period, setPeriod] = useState<PeriodKey>('today');
  const shown: CombinedPeriod = u.all[period];
  const hasCost = u.all.costScope.length > 0;
  return (
    <>
      <section className="usage-dials" aria-label="All tools">
        <figure className="usage-dial trip">
          <div className="trip-panel">
            <span className="trip-caption">Today, all tools</span>
            <span className="trip-figure">
              <Odometer text={formatTokens(u.all.today.tokensIn + u.all.today.tokensOut)} />
            </span>
          </div>
          <figcaption>Tokens in and out today. {scopeNote(u)}</figcaption>
        </figure>
      </section>

      <FlowCards />

      <section className="usage-breakdown" aria-label="All tools breakdown">
        <Periods
          period={period}
          onPick={setPeriod}
          total={
            <span className="usage-total">
              {periodLabel(period)}: <strong>{tokensText(shown.tokensIn, shown.tokensOut)}</strong> tokens
              {hasCost && (
                <>
                  , <strong>{formatCost(shown.costUsd)}</strong> estimated ({u.all.costScope.join(', ')})
                </>
              )}
            </span>
          }
        />
        <div className="usage-tables">
          <Table caption="By tool" head="Tool" lines={shown.byProvider} tokens cost={hasCost} />
          <Table caption={hasCost ? `By area (cost of ${u.all.costScope.join(', ')})` : 'By area'} head="Area" lines={shown.byStory} tokens cost={hasCost} />
        </div>
      </section>
    </>
  );
}

/**
 * Usage per tool: its own limits as dials, and what it reported, by model and by area. With
 * more than one tool seen on this machine, a tab per tool and one totalling them.
 */
export function UsageView(): React.JSX.Element {
  const { usage } = useStore();
  const seen = usage?.providers.filter((p) => p.seen) ?? [];
  const [tab, setTab] = useState<string | null>(null);
  const tabs = seen.length > 1;
  const current = tabs && tab !== null && (tab === ALL || seen.some((p) => p.id === tab)) ? tab : (seen[0]?.id ?? usage?.providers[0]?.id ?? null);
  const provider = usage?.providers.find((p) => p.id === current) ?? PENDING_PROVIDER;

  return (
    <div className="usage">
      {tabs && (
        <div className="usage-tools">
          <div className="segmented" role="group" aria-label="Tool">
            {[...seen.map((p) => ({ id: p.id, label: p.label })), { id: ALL, label: 'All' }].map((t) => (
              <button key={t.id} type="button" className={t.id === current ? 'active' : undefined} aria-pressed={t.id === current} onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
        </div>
      )}
      {usage && current === ALL ? <AllPanel u={usage} /> : <ProviderPanel key={provider.id} p={provider} loaded={usage !== null} />}
    </div>
  );
}
