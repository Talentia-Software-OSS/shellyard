import { useState } from 'react';
import type { CombinedPeriod, ProviderUsage, UsageLine, UsageSummary } from '../../shared/types.js';
import { formatCost, formatTokens, limitDisplay, zoneOf, type LimitDisplay } from '../gauges.js';
import { useStore } from '../store.js';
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

function limitNote(d: LimitDisplay, provider: string): string {
  if (d.state === 'no-data') return `No reading yet. It arrives when a ${provider} session started here answers a prompt.`;
  if (d.state === 'expired') return `This limit has reset since the last reading (${d.age}). Waiting for a new one.`;
  return `Resets in ${d.resetsIn}. Read ${d.age}.`;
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

/** One provider: its own limits as dials, and what it reported, by model and by area. */
function ProviderPanel({ p, loaded }: { p: ProviderUsage; loaded: boolean }): React.JSX.Element {
  const now = useNow();
  const [period, setPeriod] = useState<PeriodKey>('today');
  const shown = p[period];
  return (
    <>
      <section className="usage-dials" aria-label={`${p.label} limits`}>
        {p.limits.map((l) => (
          <LimitDial key={l.key} label={l.label} d={limitDisplay(l.reading, p.limitsReadAt, now)} hero={l.hero} provider={p.label} />
        ))}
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
        {shown.byModel.length === 0 ? (
          <p className="empty">Nothing recorded for {p.label} in this period. On the first start, reading what it saved on this machine takes a moment.</p>
        ) : (
          <div className="usage-tables">
            <Table caption="By model (usage goes to the model in use when it was reported)" head="Model" lines={shown.byModel} tokens cost />
            <Table caption="By area" head="Area" lines={shown.byStory} tokens={!p.reportsCost} cost={p.reportsCost} />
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

const EMPTY_PERIOD = { costUsd: 0, tokensIn: 0, tokensOut: 0, byModel: [], byStory: [] };
const PLACEHOLDER: ProviderUsage = {
  id: '',
  label: 'Claude Code',
  reportsCost: true,
  about: '',
  seen: false,
  limits: [],
  limitsReadAt: null,
  today: EMPTY_PERIOD,
  week: EMPTY_PERIOD,
  month: EMPTY_PERIOD,
};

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
  const provider = usage?.providers.find((p) => p.id === current) ?? PLACEHOLDER;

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
