// This epoch's plan, model by model: each model's budget, a bar of what calls
// have used with the 95% mark where they pause, what is left and about how many
// tokens that buys at the cap. Budget set aside by calls that failed shows on
// its own, hatched, with a note; whether sellers have put receipts on chain yet
// changes nothing the buyer paid or has left, so it sits behind "On-chain
// detail". At the 95% mark, the fork: top up, or wait for the next epoch.
// Each budget's pace comes from this node's own calls.
import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { copy, type CopyKey } from '../copy.generated.js';
import type { Budget, Call, CatalogAnswer, Plan, Subscription } from '../api/types.js';
import { fmtCount, fmtMicro, fmtTrac, modelName, pctOf, sumWei, unitsOf } from '../amounts.js';
import { relAt, sellerName } from '../shared.js';

const freeOf = (b: Budget): bigint => { const f = BigInt(b.left) - BigInt(b.held); return f > 0n ? f : 0n; };
/** Calls stop once landed and held value reach the soft ceiling. */
const atCeiling = (b: Budget): boolean => BigInt(b.used) + BigInt(b.held) >= BigInt(b.softCeiling);

/** A call that failed: no checked receipt (a `problem` other than still being on its way), not landed. */
export const failedCall = (c: Call): boolean =>
  c.state === 'held' && (c.outcome !== undefined ? c.outcome !== 'answered' && c.outcome !== 'sent' : !!c.problem && c.problem !== 'sent');

/**
 * Budget set aside by failed calls: what the node reports (`heldReserved`), else, from the calls this node can
 * list, the most their failed requests allowed. `count` is known only from the calls.
 */
export function setAsideOf(b: Budget, calls: Call[]): { wei: bigint; count: number | null } {
  const held = BigInt(b.held);
  const atMostHeld = (wei: bigint) => (wei > held ? held : wei < 0n ? 0n : wei);
  if (b.heldReserved !== undefined) return { wei: atMostHeld(BigInt(b.heldReserved)), count: null };
  const failed = calls.filter((c) => c.serviceId === b.serviceId && failedCall(c));
  return { wei: atMostHeld(failed.reduce((s, c) => s + BigInt(c.value), 0n)), count: failed.length };
}

/** What calls have used of a budget: landed, plus answers waiting for their sellers (held, less what failed calls set aside). */
const usedOf = (b: Budget, aside: bigint): bigint => BigInt(b.used) + BigInt(b.held) - aside;

function Spark({ series }: { series: number[] }): React.ReactElement {
  const max = Math.max(...series, 1);
  return (
    <span className="mkt-spark" aria-hidden>
      {series.map((v, i) => <i key={i} style={{ height: `${Math.max(8, Math.round((v / max) * 100))}%` }} />)}
    </span>
  );
}

/** One sentence on pace: will the budget last to the epoch's end at the rate so far? */
function pace(b: Budget, s: Subscription, nowMs: number): { tone: 'warn' | 'quiet'; key: CopyKey; hours?: number } {
  const total = Math.max(1, s.endsAt - s.startsAt);
  const elapsed = Math.min(total, Math.max(1, nowMs / 1000 - s.startsAt));
  const spent = pctOf(BigInt(b.used) + BigInt(b.held), b.value) / 100;
  if (spent > 0 && spent / (elapsed / total) > 1.15) {
    const runsOutIn = elapsed / spent - elapsed;
    const short = Math.max(1, Math.round((total - elapsed - runsOutIn) / 3_600));
    return { tone: 'warn', key: 'meter.pace.warn', hours: short };
  }
  return { tone: 'quiet', key: 'meter.pace.ok' };
}

function AsideNote({ wei, count }: { wei: bigint; count: number | null }): React.ReactElement {
  const key: CopyKey = count === null || count === 0 ? 'meter.aside' : count === 1 ? 'meter.aside.one' : 'meter.aside.n';
  return <div className="mkt-xs mkt-sec" data-testid="mkt-aside" data-copy={key}>{copy(key, { trac: fmtTrac(wei.toString()), n: count ?? 0 })}</div>;
}

export function Meters({ subscription: s, catalog, plan, calls, onTopUp, detail, nowMs = Date.now() }: {
  subscription: Subscription; catalog: CatalogAnswer; plan: Plan | null; calls: Call[]; onTopUp: (serviceId: string) => void;
  /** The chain's bookkeeping (the reconciliation), shown inside "On-chain detail". */
  detail?: React.ReactNode;
  nowMs?: number;
}): React.ReactElement {
  const [showDetail, setShowDetail] = useState(false);
  const label = (id: string) => modelName(catalog.services.find((x) => x.serviceId === id)?.label ?? id);
  const value = sumWei(s.budgets.map((b) => b.value));
  const asides = new Map(s.budgets.map((b) => [b.budgetIndex, setAsideOf(b, calls)]));
  const asideOf = (b: Budget) => asides.get(b.budgetIndex) ?? { wei: 0n, count: null };
  const used = s.budgets.reduce((t, b) => t + usedOf(b, asideOf(b).wei), 0n);
  const landed = sumWei(s.budgets.map((b) => b.used));
  const waiting = s.budgets.reduce((t, b) => t + BigInt(b.held) - asideOf(b).wei, 0n);
  const sparks = useMemo(() => {
    const out: Record<string, number[]> = {};
    const span = Math.max(1, s.endsAt - s.startsAt);
    for (const b of s.budgets) out[b.serviceId] = [0, 0, 0, 0, 0, 0, 0];
    for (const c of calls) {
      const i = Math.min(6, Math.max(0, Math.floor(((c.at - s.startsAt) / span) * 7)));
      if (out[c.serviceId]) out[c.serviceId][i] += c.units;
    }
    return out;
  }, [s, calls]);

  return (
    <div className="ds-card mkt-card" data-testid="mkt-subscription" data-epoch={s.epoch}>
      <div className="mkt-planhead">
        <h2 data-copy="meter.summary">{copy('meter.summary', { n: s.epoch, used: fmtTrac(used.toString()), value: fmtTrac(value) })}</h2>
        <span className="mkt-sec" data-copy="meter.resets">{copy('meter.resets', { t: relAt(s.endsAt, nowMs) })}</span>
      </div>
      <p className="mkt-muted mkt-xs" data-copy="meter.summary.note">{copy('meter.summary.note', { n: s.epoch, value: fmtTrac(value), cost: fmtTrac(s.cost) })}</p>
      {s.budgets.map((b) => {
        const aside = asideOf(b);
        const usedPct = pctOf(usedOf(b, aside.wei), b.value);
        const asidePct = pctOf(aside.wei, b.value);
        const hit = atCeiling(b);
        const pinned = plan?.services.find((p) => p.serviceId === b.serviceId)?.pinnedSeller;
        const p = pace(b, s, nowMs);
        const others = s.budgets.filter((x) => x.serviceId !== b.serviceId && !atCeiling(x));
        return (
          <div key={b.budgetIndex} className="mkt-mrow" data-testid={`mkt-meter-${b.serviceId}`} data-state={hit ? 'ceiling' : 'active'}>
            <div className="mkt-mhead">
              <span>
                <strong title={b.serviceId} data-copy="_data">{label(b.serviceId)}</strong>{' '}
                <span className="mkt-muted mkt-xs" data-copy="meter.budget">{copy('meter.budget', { value: fmtTrac(b.value) })}</span>
              </span>
              <span className="mkt-mono mkt-sec" data-copy="meter.left">{copy('meter.left', { trac: fmtTrac(freeOf(b)) })}</span>
            </div>
            <div className={`mkt-bar${hit ? ' hit' : usedPct + asidePct >= 85 ? ' warn' : ''}`} role="img" aria-label={copy('meter.bar', { used: Math.round(usedPct) })}>
              <i style={{ width: `${Math.min(100, usedPct)}%` }} />
              {aside.wei > 0n && <i className="aside" style={{ width: `${Math.min(100 - Math.min(100, usedPct), asidePct)}%` }} />}
              <b className="mark" />
            </div>
            <div className="mkt-muted mkt-xs" data-copy="meter.amounts">
              {copy('meter.amounts', { used: fmtTrac(usedOf(b, aside.wei).toString()), value: fmtTrac(b.value) })}{' '}
              {copy('meter.units', { n: fmtCount(unitsOf(freeOf(b), b.maxPricePerUnit)), price: fmtMicro(b.maxPricePerUnit) })}{' '}
              <span data-copy={pinned !== undefined ? 'meter.pinned' : 'meter.routed'}>{pinned !== undefined ? copy('meter.pinned', { seller: sellerName(pinned) }) : copy('meter.routed')}</span>
            </div>
            {aside.wei > 0n && <AsideNote wei={aside.wei} count={aside.count} />}
            {hit ? (
              <div className="mkt-fork">
                <div className="mkt-xs" data-copy="meter.hit.title">{copy('meter.hit.title')}</div>
                <button type="button" className="ds-btn ds-primary" data-testid={`mkt-topup-${b.serviceId}`} data-copy="fork.topup" onClick={() => onTopUp(b.serviceId)}>{copy('fork.topup')}</button>
                <span className="mkt-sec mkt-sm" data-copy="meter.hit.wait">
                  {copy('meter.hit.wait', { t: relAt(s.endsAt, nowMs) })}{others.length ? ` ${copy('meter.hit.switch', { alt: label(others[0].serviceId), trac: fmtTrac(freeOf(others[0])) })}` : ''}
                </span>
              </div>
            ) : (
              <div className="mkt-sparkrow">
                <Spark series={sparks[b.serviceId] ?? []} />
                <span className={`mkt-pace ${p.tone}`} data-copy={p.key}>{copy(p.key, { h: p.hours ?? 0 })}</span>
              </div>
            )}
          </div>
        );
      })}
      <div className="mkt-mrow" data-testid="mkt-onchain">
        <button type="button" className="ds-btn ds-ghost ds-sm" aria-expanded={showDetail} data-testid="mkt-onchain-toggle" data-copy="meter.onchain"
          onClick={() => setShowDetail((o) => !o)}>
          {showDetail ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}{copy('meter.onchain')}
        </button>
        <div className="mkt-muted mkt-xs" data-copy="meter.onchain.line">
          {copy('meter.onchain.line', { landed: fmtTrac(landed), waiting: fmtTrac((waiting > 0n ? waiting : 0n).toString()) })}
        </div>
        {showDetail && detail}
      </div>
    </div>
  );
}
