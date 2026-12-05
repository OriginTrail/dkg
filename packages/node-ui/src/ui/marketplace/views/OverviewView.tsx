// Overview: what this node buys and sells this epoch, side by side, and what
// needs the operator now (a model at 95% of its budget, a renewal the node
// would refuse, an offer that is not listed, a backend that stopped
// answering). Buying and selling are read apart: a node can do either, both
// or neither, and one side being off or failing never hides the other.
import React from 'react';
import { Count, StatusGlyph } from '../../components/ds/Badge.js';
import { copy, type CopyKey } from '../copy.generated.js';
import { isMarketplaceAbsent, isMarketplaceOff, marketplaceApi } from '../api/client.js';
import type { Budget, Call, CatalogAnswer, Plan, SellerStatus, Subscription } from '../api/types.js';
import { setAsideOf } from '../purchase/Meters.js';
import { fmtCount, fmtHex, fmtTrac, modelName, sumWei } from '../amounts.js';
import { ErrorCard, MarketplacePage, OffCard, refusalKey, relAt, sellerName, useLoad, useMarketplaceNav } from '../shared.js';
import { useMarketplaceDraftStore } from '../draftStore.js';

const freeOf = (b: Budget): bigint => { const f = BigInt(b.left) - BigInt(b.held); return f > 0n ? f : 0n; };
const atCeiling = (b: Budget): boolean => BigInt(b.used) + BigInt(b.held) >= BigInt(b.softCeiling);
/** Used by calls: what landed, and answers waiting for their sellers; failed calls' reserve apart, as My plan counts it. */
const usedOf = (b: Budget, calls: Call[]): bigint => BigInt(b.used) + BigInt(b.held) - setAsideOf(b, calls).wei;

function Row({ k, children }: { k: CopyKey; children: React.ReactNode }): React.ReactElement {
  return (
    <div className="mkt-mhead mkt-prow">
      <span className="mkt-muted" data-copy={k}>{copy(k)}</span>
      <span>{children}</span>
    </div>
  );
}

function Buying({ catalog, subsRead, current, next, plan, planKnown, calls, err, onOpen }: {
  catalog: CatalogAnswer | null;
  /** Whether the subscriptions were read: without them, whether this epoch is paid is not known. */
  subsRead: boolean;
  current: Subscription | null; next: Subscription | null; plan: Plan | null;
  /** Whether the plan was read: a node without one answers so, and a failed read says nothing either way. */
  planKnown: boolean;
  calls: Call[]; err: unknown; onOpen: () => void;
}): React.ReactElement {
  const off = isMarketplaceOff(err) || isMarketplaceAbsent(err);
  const value = current ? sumWei(current.budgets.map((b) => b.value)) : 0n;
  const used = current ? current.budgets.reduce((t, b) => t + usedOf(b, calls), 0n) : 0n;
  const left = current ? current.budgets.reduce((t, b) => t + freeOf(b), 0n) : 0n;
  return (
    <div className="ds-card mkt-card" data-testid="mkt-ov-buying" data-state={off ? 'off' : current ? 'active' : 'none'}>
      <h2 data-copy="ov.buying">{copy('ov.buying')}</h2>
      {off && <p className="mkt-sec mkt-sm" data-copy="ov.buying.off">{copy('ov.buying.off')}</p>}
      {!off && err && !(catalog && subsRead) ? <ErrorCard err={err} /> : null}
      {!off && catalog && subsRead && !current && <p className="mkt-sec mkt-sm" data-copy="ov.buying.none">{copy('ov.buying.none', { n: catalog.epoch })}</p>}
      {current && (
        <>
          <div className="mkt-big" data-copy="ov.buying.used">{copy('ov.buying.used', { used: fmtTrac(used), value: fmtTrac(value) })}</div>
          <div className="mkt-muted mkt-xs" data-copy="ov.buying.left">{copy('ov.buying.left', { trac: fmtTrac(left), n: current.budgets.length, t: relAt(current.endsAt) })}</div>
          <Row k="ov.next">
            {next
              ? <span data-copy="ov.next.funded">{copy('ov.next.funded', { cost: fmtTrac(next.cost) })}</span>
              : plan?.next
                ? <span data-copy="ov.next.renews">{copy('ov.next.renews', { cost: fmtTrac(plan.next.cost), t: relAt(plan.next.at) })}</span>
                : <span data-copy={planKnown ? 'ov.next.none' : 'ov.unknown'}>{copy(planKnown ? 'ov.next.none' : 'ov.unknown')}</span>}
          </Row>
          <Row k="ov.renew">
            {plan?.renew
              ? <span data-copy="ov.renew.until">{copy('ov.renew.until', { n: plan.renewUntilEpoch ?? '—' })}</span>
              : <span data-copy={planKnown ? 'ov.renew.off' : 'ov.unknown'}>{copy(planKnown ? 'ov.renew.off' : 'ov.unknown')}</span>}
          </Row>
        </>
      )}
      {!off && <div className="mkt-fork"><button type="button" className="ds-btn" data-testid="mkt-ov-open-plan" data-copy="ov.open.plan" onClick={onOpen}>{copy('ov.open.plan')}</button></div>}
    </div>
  );
}

function Selling({ s, err, onOpen, onStart }: { s: SellerStatus | null; err: unknown; onOpen: () => void; onStart: () => void }): React.ReactElement {
  const off = isMarketplaceOff(err) || isMarketplaceAbsent(err);
  const l = s?.ledger;
  return (
    <div className="ds-card mkt-card" data-testid="mkt-ov-selling" data-state={off ? 'off' : s ? 'active' : 'none'}>
      <h2 data-copy="ov.selling">{copy('ov.selling')}</h2>
      {off && (
        <>
          <p className="mkt-sec mkt-sm" data-copy="ov.selling.off">{copy('ov.selling.off')}</p>
          <div className="mkt-fork"><button type="button" className="ds-btn" data-copy="ov.start" onClick={onStart}>{copy('ov.start')}</button></div>
        </>
      )}
      {!off && err && !s ? <ErrorCard err={err} /> : null}
      {s && l && (
        <>
          <div className="mkt-big" data-copy="ov.selling.served">{copy('ov.selling.served', { trac: fmtTrac(sumWei([l.heldValue, l.landedValue])) })}</div>
          <div className="mkt-muted mkt-xs" data-copy="ov.selling.calls">{copy('ov.selling.calls', { n: fmtCount(l.served + l.sent + l.landed + l.refused + l.missed) })}</div>
          <Row k="ov.receipts">
            <span data-copy="ov.receipts.line">{copy('ov.receipts.line', { onchain: fmtCount(l.landed), waiting: fmtCount(l.served + l.sent), t: relAt(s.nextLandingAt) })}</span>
          </Row>
          <Row k="ov.ended">
            <span data-copy={s.ended.length ? 'ov.ended.line' : 'operate.ended.none'}>
              {s.ended.length ? copy('ov.ended.line', { list: s.ended.slice(0, 3).map((e) => fmtTrac(e.gross)).join(', ') }) : copy('operate.ended.none')}
            </span>
          </Row>
          <div className="mkt-fork"><button type="button" className="ds-btn" data-testid="mkt-ov-open-earnings" data-copy="ov.open.earnings" onClick={onOpen}>{copy('ov.open.earnings')}</button></div>
        </>
      )}
    </div>
  );
}

interface Need { id: string; tone: 'warning' | 'danger'; key: CopyKey; vars: Record<string, string | number>; action?: { key: CopyKey; run: () => void } }

export function OverviewView(): React.ReactElement {
  const cat = useLoad(() => marketplaceApi.catalog());
  const subs = useLoad(() => marketplaceApi.subscriptions());
  const planned = useLoad(() => marketplaceApi.plan());
  const seller = useLoad(() => marketplaceApi.sellerStatus());
  const funding = useLoad(() => marketplaceApi.funding());
  // The calls this node can list, for the part of a budget failed calls set aside; without the node-admin token there are none.
  const activity = useLoad(() => marketplaceApi.activity());
  const go = useMarketplaceNav();
  const askPlans = useMarketplaceDraftStore((s) => s.askPlans);
  const catalog = cat.data;
  const epoch = catalog?.epoch ?? seller.data?.epoch ?? null;
  const current = subs.data?.subscriptions.find((x) => x.epoch === epoch) ?? null;
  const next = subs.data?.subscriptions.find((x) => epoch !== null && x.epoch === epoch + 1) ?? null;
  const plan = planned.data;
  const s = seller.data;
  const label = (id: string) => modelName(catalog?.services.find((x) => x.serviceId === id)?.label ?? fmtHex(id));
  const buyingErr = cat.err ?? subs.err;
  const buyingOff = isMarketplaceOff(buyingErr) || isMarketplaceAbsent(buyingErr);
  const sellingOff = isMarketplaceOff(seller.err) || isMarketplaceAbsent(seller.err);

  if (buyingOff && sellingOff) {
    const absent = isMarketplaceAbsent(buyingErr) && isMarketplaceAbsent(seller.err);
    return <MarketplacePage page="overview" state={absent ? 'absent' : 'off'}><OffCard absent={absent} /></MarketplacePage>;
  }
  const waiting = (cat.loading && !catalog && !cat.err) || (subs.loading && !subs.data && !subs.err) || (seller.loading && !s && !seller.err);
  if (waiting) {
    return <MarketplacePage page="overview" state="loading"><div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div></MarketplacePage>;
  }

  const needs: Need[] = [];
  for (const b of current?.budgets ?? []) {
    if (!atCeiling(b)) continue;
    needs.push({ id: `ceiling-${b.serviceId}`, tone: 'warning', key: 'ov.need.ceiling', vars: { model: label(b.serviceId), t: relAt(current?.endsAt) },
      action: { key: 'fork.topup', run: () => { askPlans({ kind: 'top-up', serviceId: b.serviceId }); go('plans'); } } });
  }
  if (plan?.next?.refusal) {
    needs.push({ id: 'renewal', tone: 'danger', key: 'ov.need.renewal', vars: { reason: copy(refusalKey(plan.next.refusal)) }, action: { key: 'ov.open.plan', run: () => go('plans') } });
  }
  for (const o of s?.offerings ?? []) {
    if (o.connector === 'down') needs.push({ id: `down-${o.serviceId}`, tone: 'danger', key: 'ov.need.down', vars: { model: label(o.serviceId) }, action: { key: 'ov.open.services', run: () => go('services') } });
    if (o.listing && !o.listing.listed && !o.listing.withdrawn) {
      needs.push({ id: `listing-${o.serviceId}`, tone: 'danger', key: 'ov.need.listing', vars: { model: label(o.serviceId) }, action: { key: 'ov.open.services', run: () => go('services') } });
    }
  }

  const w = funding.data?.buyerWallet;
  return (
    <MarketplacePage page="overview" state="active" epoch={epoch}>
      {epoch !== null && (
        <div className="mkt-muted mkt-sm" data-testid="mkt-ov-epoch" data-copy="ov.epoch">
          {copy('ov.epoch', { n: epoch, t: relAt(current?.endsAt ?? s?.endsAt ?? funding.data?.epochEndsAt) })}
        </div>
      )}
      <div className="mkt-two">
        <Buying catalog={catalog} subsRead={!!subs.data} current={current} next={next} plan={plan} planKnown={planned.status.state === 'resolved'}
          calls={activity.data?.calls ?? []} err={buyingErr} onOpen={() => go('plans')} />
        <Selling s={s} err={seller.err} onOpen={() => go('earnings')} onStart={() => go('services')} />
      </div>
      <div className="ds-card mkt-card" data-testid="mkt-ov-needs">
        <div className="mkt-planhead">
          <h2 data-copy="ov.needs">{copy('ov.needs')}</h2>
          {needs.length > 0 && <Count value={needs.length} tone="attention" />}
        </div>
        {needs.length === 0 && <div className="mkt-muted mkt-xs" data-copy="ov.needs.none">{copy('ov.needs.none')}</div>}
        {needs.map((n) => (
          <div key={n.id} className="mkt-mhead mkt-prow" data-testid={`mkt-ov-need-${n.id}`}>
            <span className="mkt-sm" data-copy={n.key}><StatusGlyph tone={n.tone} />{' '}{copy(n.key, n.vars)}</span>
            {n.action && <button type="button" className="ds-btn ds-sm" data-copy={n.action.key} onClick={n.action.run}>{copy(n.action.key)}</button>}
          </div>
        ))}
      </div>
      <div className="ds-card mkt-card" data-testid="mkt-ov-node">
        <h2 data-copy="ov.node">{copy('ov.node')}</h2>
        <Row k="ov.node.buying">
          <span data-copy={buyingOff ? 'ov.off' : 'ov.node.buying.on'}>{buyingOff ? copy('ov.off') : copy('ov.node.buying.on', { wallet: w ? fmtHex(w.address) : '—' })}</span>
        </Row>
        <Row k="ov.node.selling">
          {s && !sellingOff
            ? <span data-copy="ov.node.selling.on">{copy('ov.node.selling.on', { id: sellerName(s.identityId, s.name) })}</span>
            : <span data-copy={sellingOff ? 'ov.off' : 'ov.unknown'}>{copy(sellingOff ? 'ov.off' : 'ov.unknown')}</span>}
        </Row>
      </div>
    </MarketplacePage>
  );
}
