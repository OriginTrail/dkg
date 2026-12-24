// This epoch's subscription, budget by budget: a bar of landed, held and
// left value with the 95% mark where calls stop, about how many tokens are
// left at the cap, and the reset at the epoch's end. At the soft ceiling, the
// fork: top up, or wait for the next epoch. Each budget's pace comes from
// this node's own calls. With the node's automatic top-ups: each budget's
// top-ups this epoch against its limit, when the next is expected, and the
// last one's refusal, with what to do about it: the node sends no other until
// a budget's value changes, as a top-up by hand changes it.
import React, { useMemo } from 'react';
import { Card } from '../../components/ds/Card.js';
import { copy, type CopyKey } from '../copy.generated.js';
import type { Budget, BudgetTopUps, Call, CatalogAnswer, Plan, Subscription } from '../api/types.js';
import { fmtCount, fmtTrac, pctOf, sumWei, unitsOf } from '../amounts.js';
import { priceText } from '../parts/price.js';
import { refusalCopy, relAt, sellerName } from '../shared.js';
import { Fill } from '../parts/Item.js';
import { nameIn } from '../parts/names.js';

const freeOf = (b: Budget): bigint => { const f = BigInt(b.left) - BigInt(b.held); return f > 0n ? f : 0n; };
/** A knowledge budget, of the query class: its calls are priced per call. */
const callsOf = (b: Budget): boolean => b.serviceClass === 'query';
/** Calls stop once landed and held value reach the soft ceiling. */
const atCeiling = (b: Budget): boolean => BigInt(b.used) + BigInt(b.held) >= BigInt(b.softCeiling);
/** A top-up the node expects to send within the minute: one it is sending now. */
const NOW_MS = 60_000;
/** A reason set after a colon: lower-case, unless its first word is one such as TRAC. */
const midSentence = (s: string): string => s.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());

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

export function Meters({ subscription: s, catalog, plan, calls, onTopUp, nowMs = Date.now() }: {
  subscription: Subscription; catalog: CatalogAnswer; plan: Plan | null; calls: Call[]; onTopUp: (serviceId: string) => void; nowMs?: number;
}): React.ReactElement {
  const label = (id: string) => nameIn(catalog.services, id);
  // The node's automatic top-ups of this epoch, budget by budget: off when no budget may get one.
  const auto = plan?.topUps?.epoch === s.epoch ? plan.topUps : null;
  const autoOf = (serviceId: string): BudgetTopUps | null => auto?.services.find((t) => t.serviceId.toLowerCase() === serviceId.toLowerCase()) ?? null;
  const autoOff = !!auto && auto.services.every((t) => BigInt(t.limit) === 0n);
  // The last top-up's refusal: one whose outcome the node cannot tell yet, the buyer wallet short of TRAC, or another.
  const refusedKey: CopyKey | null = !auto?.refusal ? null : auto.refusal === 'TopUpOutcomeUnknown' ? 'meter.topups.unknown'
    : auto.refusal === 'ERC20InsufficientBalance' ? 'meter.topups.refused.trac' : 'meter.topups.refused';
  const offKey: CopyKey = plan && !plan.renew ? 'meter.topups.off.renew' : 'meter.topups.off';
  const value = sumWei(s.budgets.map((b) => b.value));
  const landed = pctOf(sumWei(s.budgets.map((b) => b.used)), value);
  const held = pctOf(sumWei(s.budgets.map((b) => b.held)), value);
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
    <Card data-testid="mkt-subscription" data-epoch={s.epoch}>
      <div className="mkt-planhead">
        <h2 data-copy="meter.summary">{copy('meter.summary', { n: s.epoch, pct: Math.round(landed), held: Math.round(held) })}</h2>
        <span className="mkt-sec" data-copy="meter.resets">{copy('meter.resets', { t: relAt(s.endsAt, nowMs) })}</span>
      </div>
      <p className="mkt-muted mkt-xs" data-copy="meter.summary.note">{copy('meter.summary.note', { value: fmtTrac(value), cost: fmtTrac(s.cost), source: s.source.kind === 'account' ? copy('source.account', { id: s.source.accountId }) : copy('source.wallet') })}</p>
      {autoOff && <p className="mkt-muted mkt-xs" data-testid="mkt-topups-off" data-copy={offKey}>{copy(offKey)}</p>}
      {refusedKey && (
        <div className="mkt-xs mkt-errline" data-testid="mkt-topups-refused" data-copy={refusedKey}>
          {copy(refusedKey, { reason: midSentence(refusalCopy(auto?.refusal, auto?.refusalArgs).message) })}
        </div>
      )}
      {s.budgets.map((b) => {
        const usedPct = pctOf(b.used, b.value);
        const heldPct = pctOf(b.held, b.value);
        const leftPct = Math.max(0, Math.round(100 - usedPct - heldPct));
        const hit = atCeiling(b);
        const pinned = plan?.services.find((p) => p.serviceId === b.serviceId)?.pinnedSeller;
        const p = pace(b, s, nowMs);
        const others = s.budgets.filter((x) => x.serviceId !== b.serviceId && !atCeiling(x));
        // The budget's automatic top-ups, while it may get one; the next, when the node expects it.
        const t = autoOf(b.serviceId);
        const tops = t && BigInt(t.limit) > 0n ? t : null;
        const next = tops?.topUpAt ?? null;
        const nextNow = next !== null && next * 1000 <= nowMs + NOW_MS;
        return (
          <div key={b.budgetIndex} className="mkt-mrow" data-testid={`mkt-meter-${b.serviceId}`} data-state={hit ? 'ceiling' : 'active'}>
            <div className="mkt-mhead">
              <span data-copy="meter.line">
                <strong title={b.serviceId} data-copy="_data">{label(b.serviceId)}</strong>{' '}
                <span className="mkt-muted mkt-xs" data-copy={pinned !== undefined ? 'meter.pinned' : 'meter.routed'}>{pinned !== undefined ? copy('meter.pinned', { seller: sellerName(pinned) }) : copy('meter.routed')}</span>
                {' — '}{copy('meter.line', { landed: Math.round(usedPct), held: Math.round(heldPct) })}
              </span>
              <span className="mkt-figure mkt-sec" data-copy="chip.left">{copy('chip.left', { pct: leftPct })}</span>
            </div>
            <div className={`mkt-bar${hit ? ' hit' : usedPct + heldPct >= 85 ? ' warn' : ''}`} role="img" aria-label={copy('meter.bar', { landed: Math.round(usedPct), held: Math.round(heldPct) })}>
              <Fill pct={usedPct} />
              <Fill className="held" pct={Math.min(100 - Math.min(100, usedPct), heldPct)} />
              <b className="mark" />
            </div>
            <div className="mkt-muted mkt-xs" data-copy="meter.amounts">
              {copy('meter.amounts', { used: fmtTrac(b.used), held: fmtTrac(b.held), left: fmtTrac(freeOf(b)), value: fmtTrac(b.value) })}
              {', '}{copy(callsOf(b) ? 'meter.units.calls' : 'meter.units', { n: fmtCount(unitsOf(freeOf(b), b.maxPricePerUnit)), price: priceText(b.maxPricePerUnit, callsOf(b) ? 'call' : 'token') })}
            </div>
            {tops && (
              <div className="mkt-muted mkt-xs" data-testid={`mkt-topups-${b.serviceId}`} data-copy="meter.topups">
                {copy('meter.topups', { added: fmtTrac(tops.toppedUp), limit: fmtTrac(tops.limit) })}
                {tops.runsOutAt !== null && next === null && <span data-copy="meter.topups.none">{`, ${copy('meter.topups.none')}`}</span>}
              </div>
            )}
            {hit ? (
              <div className="mkt-fork">
                <div className="mkt-xs" data-copy="meter.hit.title">{copy('meter.hit.title')}</div>
                <div className="mkt-muted mkt-xs" data-copy="meter.hit.why">{copy('meter.hit.why')}</div>
                {next !== null && <div className="mkt-sec mkt-xs" data-testid={`mkt-topup-auto-${b.serviceId}`} data-copy={nextNow ? 'meter.topup.now' : 'meter.pace.topup'}>{nextNow ? copy('meter.topup.now') : copy('meter.pace.topup', { t: relAt(next, nowMs) })}</div>}
                <button type="button" className="ds-btn ds-primary" data-testid={`mkt-topup-${b.serviceId}`} data-copy="fork.topup" onClick={() => onTopUp(b.serviceId)}>{copy('fork.topup')}</button>
                <span className="mkt-sec mkt-sm" data-copy="meter.hit.wait">
                  {copy('meter.hit.wait', { t: relAt(s.endsAt, nowMs) })}{others.length ? `${copy('meter.hit.switch', { alt: label(others[0].serviceId), pct: Math.round(100 - pctOf(BigInt(others[0].used) + BigInt(others[0].held), others[0].value)) })}` : ''}
                </span>
              </div>
            ) : (
              <div className="mkt-sparkrow">
                <Spark series={sparks[b.serviceId] ?? []} />
                {next !== null ? (
                  <span className="mkt-pace quiet" data-testid={`mkt-topup-next-${b.serviceId}`} data-copy={nextNow ? 'meter.topup.now' : 'meter.pace.topup'}>
                    {nextNow ? copy('meter.topup.now') : copy('meter.pace.topup', { t: relAt(next, nowMs) })}
                  </span>
                ) : <span className={`mkt-pace ${p.tone}`} data-copy={p.key}>{copy(p.key, { h: p.hours ?? 0 })}</span>}
              </div>
            )}
          </div>
        );
      })}
      <p className="mkt-muted mkt-xs" data-copy="meter.held.note">{copy('meter.held.note')}</p>
    </Card>
  );
}
