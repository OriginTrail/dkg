// Overview: the section's first page. What this node buys and sells this
// epoch side by side, what needs the operator (each with its cause and the
// action that deals with it), and the node's marketplace settings, which the
// UI writes instead of the config file.
import React, { useState } from 'react';
import { Card } from '../../components/ds/Card.js';
import { RefreshCw } from 'lucide-react';
import { Badge, Count } from '../../components/ds/Badge.js';
import { copy } from '../copy.generated.js';
import { isMarketplaceAbsent, isMarketplaceOff, marketplaceApi, needsNodeAdmin } from '../api/client.js';
import { pendingApi } from '../api/pending-client.js';
import { receiptsOf, waitingOf, type Alert, type Earnings, type MarketplaceStatus, type PaySchedule, type SellerService } from '../api/pending-types.js';
import type { CatalogAnswer, Plan, SellerStatus, Subscription } from '../api/types.js';
import { fmtHex, fmtTrac, pctOf, sumWei } from '../amounts.js';
import { ErrorCard, MarketplacePage, OffCard, relAt, useLoad } from '../shared.js';
import { useMarketplaceNav } from '../navigation.js';
import { useMarketplaceDraftStore } from '../draftStore.js';
import { Facts, Fill, ShareBar } from '../parts/Item.js';
import { ItemRow } from '../../components/ds/ItemRow.js';
import { useMarketplaceStatus } from '../parts/status.js';
import { fmtTime } from '../amounts.js';
import { NodeSettings } from './overview/NodeSettings.js';
import { nameIn } from '../parts/names.js';

const pct = (bps: number) => (bps / 100).toLocaleString('en-US', { maximumFractionDigits: 1 });

function BuyingCard({ current, next, plan, schedule, calls, keys }: {
  current: Subscription | null; next: Subscription | null; plan: Plan | null; schedule: PaySchedule | null;
  calls: number | null; keys: number | null;
}): React.ReactElement {
  const go = useMarketplaceNav();
  if (!current && !plan) {
    return (
      <Card data-testid="mkt-ov-buying" data-state="none">
        <div className="mkt-cardhead"><h2 data-copy="ov.buying">{copy('ov.buying')}</h2><Badge tone="neutral" data-copy="ov.buying.none">{copy('ov.buying.none')}</Badge></div>
        <p className="mkt-sec mkt-sm" data-copy="ov.buying.none.body">{copy('ov.buying.none.body')}</p>
        <div className="mkt-fork"><button type="button" className="ds-btn" data-testid="mkt-ov-open-plans" data-copy="ov.buying.start" onClick={() => go('plans', 'epoch')}>{copy('ov.buying.start')}</button></div>
      </Card>
    );
  }
  const value = current ? sumWei(current.budgets.map((b) => b.value)) : 0n;
  const used = current ? sumWei(current.budgets.map((b) => b.used)) : 0n;
  const held = current ? sumWei(current.budgets.map((b) => b.held)) : 0n;
  const left = value - used - held;
  const renews = schedule?.steps.find((s) => s.state === 'scheduled');
  const source = (s: { kind: string; accountId?: string } | undefined) => (s?.kind === 'account' ? copy('source.account', { id: s.accountId ?? '' }) : copy('source.wallet'));
  return (
    <Card data-testid="mkt-ov-buying" data-state={current ? 'funded' : 'unfunded'}>
      <div className="mkt-cardhead">
        <h2 data-copy="ov.buying">{copy('ov.buying')}</h2>
        {current
          ? <Badge tone="success" data-copy="ov.buying.funded">{copy('ov.buying.funded', { n: current.epoch })}</Badge>
          : <Badge tone="warning" data-copy="ov.buying.unfunded">{copy('ov.buying.unfunded')}</Badge>}
      </div>
      {current ? (
        <>
          <div className="mkt-big" data-copy="ov.buying.paid"><strong>{copy('ov.trac', { trac: fmtTrac(current.cost) })}</strong>{' '}<span className="mkt-sec mkt-sm">{copy('ov.buying.paid')}</span></div>
          <div className="mkt-bar" role="img" aria-label={copy('meter.bar', { landed: Math.round(pctOf(used, value)), held: Math.round(pctOf(held, value)) })}>
            <Fill pct={pctOf(used, value)} /><Fill className="held" pct={pctOf(held, value)} /><b className="mark" />
          </div>
          <div className="mkt-muted mkt-xs" data-copy="ov.buying.line">{copy('ov.buying.line', { used: fmtTrac(used), held: fmtTrac(held), left: fmtTrac(left > 0n ? left : 0n), n: current.budgets.length })}</div>
        </>
      ) : <p className="mkt-sec mkt-sm" data-copy="ov.buying.unfunded.body">{copy('ov.buying.unfunded.body')}</p>}
      <Facts testId="mkt-ov-buying-facts" rows={[
        { key: 'ov.calls', value: calls === null ? '—' : copy('ov.calls.value', { n: calls, keys: keys ?? 0 }) },
        { key: 'ov.next', value: next ? copy('ov.next.funded', { trac: fmtTrac(next.cost), source: source(next.source) }) : copy('ov.next.none'), testId: 'mkt-ov-next' },
        { key: 'ov.renews', value: renews ? copy('ov.renews.value', { n: renews.toEpoch ?? '—', trac: fmtTrac(renews.total ?? '0') }) : copy('ov.renews.none'), testId: 'mkt-ov-renews' },
      ]} />
      <div className="mkt-fork"><button type="button" className="ds-btn" data-testid="mkt-ov-open-plans" data-copy="ov.open.plans" onClick={() => go('plans', 'epoch')}>{copy('ov.open.plans')}</button></div>
    </Card>
  );
}

function SellingCard({ status, seller, services, earnings, notSelling }: {
  status: MarketplaceStatus | null; seller: SellerStatus | null; services: SellerService[] | null; earnings: Earnings | null; notSelling: boolean;
}): React.ReactElement {
  const go = useMarketplaceNav();
  if (notSelling || !seller) {
    const edge = status?.role === 'edge';
    return (
      <Card data-testid="mkt-ov-selling" data-state={edge ? 'edge' : 'off'}>
        <div className="mkt-cardhead"><h2 data-copy="ov.selling">{copy('ov.selling')}</h2><Badge tone="neutral" data-copy="ov.selling.none">{copy('ov.selling.none')}</Badge></div>
        <p className="mkt-sec mkt-sm" data-copy={edge ? 'ov.selling.edge' : 'ov.selling.off'}>{copy(edge ? 'ov.selling.edge' : 'ov.selling.off')}</p>
        <div className="mkt-fork"><button type="button" className="ds-btn" data-testid="mkt-ov-open-operate" data-copy={edge ? 'ov.open.operate' : 'ov.selling.start'} onClick={() => go('operate', 'services')}>{copy(edge ? 'ov.open.operate' : 'ov.selling.start')}</button></div>
      </Card>
    );
  }
  // The services as Operate lists them; the seller status's offerings where the node can't list them yet.
  const listing = services ? services.map((x) => x.listing) : seller.offerings.map((o) => o.listing);
  const listed = listing.filter((x) => x?.listed).length;
  const all = listed === listing.length;
  const l = seller.ledger;
  return (
    <Card data-testid="mkt-ov-selling" data-state="selling">
      <div className="mkt-cardhead">
        <h2 data-copy="ov.selling">{copy('ov.selling')}</h2>
        <Badge tone={all ? 'success' : 'warning'} data-copy="ov.selling.listed">{copy('ov.selling.listed', { n: listed, of: listing.length })}</Badge>
      </div>
      {earnings ? (
        <>
          <div className="mkt-big" data-copy="ov.selling.reward"><strong>{copy('ov.trac.about', { trac: fmtTrac(earnings.reward.value) })}</strong>{' '}<span className="mkt-sec mkt-sm">{copy('ov.selling.reward')}</span></div>
          <ShareBar pct={earnings.share.blendedBps / 100} label={copy('ov.selling.share.bar', { pct: pct(earnings.share.blendedBps) })} />
          <div className="mkt-muted mkt-xs" data-copy="ov.selling.line">{copy('ov.selling.line', { pct: pct(earnings.share.blendedBps), pool: fmtTrac(earnings.pool.value), fee: pct(earnings.operatorFeeBps), op: fmtTrac(earnings.operator.value) })}</div>
        </>
      ) : <div className="mkt-muted mkt-xs" data-copy="ov.selling.reward.none">{copy('ov.selling.reward.none')}</div>}
      <Facts testId="mkt-ov-selling-facts" rows={[
        // The ledger counts each receipt by the state it is in now: every state together is every call served.
        { key: 'ov.served', value: copy('ov.served.value', { n: receiptsOf(l), trac: fmtTrac(seller.thisEpoch.servedValue) }) },
        { key: 'ov.landed', value: copy('ov.landed.value', { n: l.landed, waiting: waitingOf(l) }) },
        { key: 'ov.landing', value: relAt(seller.nextLandingAt) },
      ]} />
      <div className="mkt-fork"><button type="button" className="ds-btn" data-testid="mkt-ov-open-operate" data-copy="ov.open.operate" onClick={() => go('operate', 'services')}>{copy('ov.open.operate')}</button></div>
    </Card>
  );
}

function NeedsYou({ alerts, err, catalog, onChanged }: { alerts: Alert[] | null; err: unknown; catalog: CatalogAnswer | null; onChanged: () => void }): React.ReactElement {
  const go = useMarketplaceNav();
  const askPlans = useMarketplaceDraftStore((s) => s.askPlans);
  const [checked, setChecked] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<unknown>(null);
  const name = (id?: string) => (id ? nameIn(catalog?.services, id, fmtHex(id)) : '');
  const check = (a: Alert) => {
    if (!a.serviceId || busy) return;
    setBusy(a.id); setActionErr(null);
    pendingApi.checkService(a.serviceId)
      .then((r) => { setChecked((c) => ({ ...c, [a.id]: r.state === 'up' ? copy('ov.alert.checked.up') : copy('ov.alert.checked.down', { t: relAt(r.checkedAt) }) })); onChanged(); })
      .catch(setActionErr).finally(() => setBusy(null));
  };
  const row = (a: Alert) => {
    const n = name(a.serviceId);
    switch (a.kind) {
      case 'budget-ceiling':
        return { title: copy('ov.alert.ceiling', { name: n }), reason: copy('ov.alert.ceiling.body', { next: a.facts.next ?? '—', t: relAt(Number(a.facts.endsAt)) }),
          action: <button type="button" className="ds-btn ds-primary" data-testid={`mkt-ov-fix-${a.id}`} data-copy="fork.topup" onClick={() => { askPlans({ kind: 'top-up', serviceId: a.serviceId! }); go('plans', 'epoch'); }}>{copy('fork.topup')}</button> };
      case 'offer-unlisted':
        if (a.facts.problem === 'no-gas') {
          return { title: copy('ov.alert.unlisted', { name: n }), reason: copy('ov.alert.unlisted.gas', { time: fmtTime(Number(a.facts.retryAt)) }),
            action: <button type="button" className="ds-btn" data-testid={`mkt-ov-fix-${a.id}`} data-copy="ov.open.wallets" onClick={() => go('operate', 'wallets')}>{copy('ov.open.wallets')}</button> };
        }
        return { title: copy('ov.alert.unlisted', { name: n }), reason: copy('ov.alert.unlisted.body', { time: fmtTime(Number(a.facts.retryAt)) }),
          action: <button type="button" className="ds-btn" data-testid={`mkt-ov-fix-${a.id}`} data-copy="ov.alert.addtrac" onClick={() => go('operate', 'wallets')}>{copy('ov.alert.addtrac')}</button> };
      case 'backend-down':
        return { title: copy('ov.alert.backend', { name: n, time: fmtTime(Number(a.facts.since)) }), reason: checked[a.id] ?? copy('ov.alert.backend.body'),
          action: <button type="button" className="ds-btn" data-testid={`mkt-ov-fix-${a.id}`} data-copy="ov.alert.check" disabled={busy === a.id} onClick={() => check(a)}>{busy === a.id ? copy('state.working') : <><RefreshCw size={14} aria-hidden="true" />{copy('ov.alert.check')}</>}</button> };
      case 'renewal-refused':
        return { title: copy('ov.alert.renewal', { n: a.facts.epoch ?? '—' }), reason: copy('ov.alert.renewal.body'),
          action: <button type="button" className="ds-btn" data-testid={`mkt-ov-fix-${a.id}`} data-copy="ov.open.funding" onClick={() => go('plans', 'funding')}>{copy('ov.open.funding')}</button> };
      case 'receipts-at-risk':
        return { title: copy('ov.alert.receipts', { n: a.facts.receipts ?? '—' }), reason: copy('ov.alert.receipts.body'),
          action: <button type="button" className="ds-btn" data-testid={`mkt-ov-fix-${a.id}`} data-copy="ov.open.landing" onClick={() => go('operate', 'landing')}>{copy('ov.open.landing')}</button> };
      default:
        return { title: copy('ov.alert.wallet'), reason: copy('ov.alert.wallet.body', { eth: a.facts.eth ?? '—' }),
          action: <button type="button" className="ds-btn" data-testid={`mkt-ov-fix-${a.id}`} data-copy="ov.open.wallets" onClick={() => go('operate', 'wallets')}>{copy('ov.open.wallets')}</button> };
    }
  };
  return (
    <Card data-testid="mkt-ov-needs">
      <div className="mkt-cardhead">
        <h2 data-copy="ov.needs">{copy('ov.needs')}</h2>
        {alerts && alerts.length > 0 ? <Count value={alerts.length} tone="attention" aria-label={copy('ov.needs.count', { n: alerts.length })} /> : null}
      </div>
      {err && !alerts ? (isMarketplaceAbsent(err) ? <div className="mkt-muted mkt-xs" data-copy="ov.needs.absent">{copy('ov.needs.absent')}</div> : <ErrorCard err={err} />) : null}
      {alerts && alerts.length === 0 && <div className="mkt-muted mkt-sm" data-copy="ov.needs.none">{copy('ov.needs.none')}</div>}
      {alerts?.map((a) => {
        const r = row(a);
        return <ItemRow key={a.id} tone={a.tone} testId={`mkt-ov-alert-${a.kind}`} state={a.kind} title={<strong>{r.title}</strong>} reason={r.reason} actions={r.action} />;
      })}
      {actionErr ? <ErrorCard err={actionErr} /> : null}
    </Card>
  );
}

export function OverviewView(): React.ReactElement {
  const { status, err: statusErr, reload: reloadStatus } = useMarketplaceStatus();
  const subs = useLoad(() => marketplaceApi.subscriptions());
  const planned = useLoad(() => marketplaceApi.plan());
  const schedule = useLoad(() => pendingApi.schedule());
  const activity = useLoad(() => marketplaceApi.activity());
  const keys = useLoad(() => marketplaceApi.keys());
  const seller = useLoad(() => marketplaceApi.sellerStatus());
  const earnings = useLoad(() => pendingApi.earnings());
  const services = useLoad(() => pendingApi.services());
  const alerts = useLoad(() => pendingApi.alerts());
  const cat = useLoad(() => marketplaceApi.catalog());
  const reloadAll = () => { reloadStatus(); subs.reload(); planned.reload(); schedule.reload(); seller.reload(); earnings.reload(); services.reload(); alerts.reload(); };

  if (isMarketplaceAbsent(statusErr) && isMarketplaceAbsent(subs.err)) return <MarketplacePage page="overview" state="absent"><OffCard absent /></MarketplacePage>;
  if (!status && !statusErr) return <MarketplacePage page="overview" state="loading"><Card className="mkt-muted" data-copy="state.loading">{copy('state.loading')}</Card></MarketplacePage>;
  const off = status ? !status.buying : isMarketplaceOff(subs.err);
  if (off) {
    return (
      <MarketplacePage page="overview" state="off" clock="clock.note.overview">
        <OffCard />
        {status && <NodeSettings status={status} onSaved={reloadAll} />}
      </MarketplacePage>
    );
  }
  const epoch = status?.epoch ?? cat.data?.epoch ?? null;
  const all = subs.data?.subscriptions ?? [];
  const current = all.find((s) => s.epoch === epoch) ?? null;
  const next = all.find((s) => epoch !== null && s.epoch === epoch + 1) ?? null;
  const calls = activity.data ? activity.data.calls.length : null;
  const keyCount = activity.data ? new Set(activity.data.calls.map((c) => c.keyId)).size : keys.data ? keys.data.keys.filter((k) => !k.revoked).length : null;
  const sellingOff = isMarketplaceOff(seller.err) || (status ? !status.selling : false);
  return (
    <MarketplacePage page="overview" state="ok" clock="clock.note.overview">
      {subs.err && !subs.data ? <ErrorCard err={subs.err} onRetry={reloadAll} /> : null}
      <div className="mkt-ov-grid">
        <BuyingCard current={current} next={next} plan={planned.data} schedule={schedule.data}
          calls={needsNodeAdmin(activity.err) ? null : calls} keys={keyCount} />
        <SellingCard status={status} seller={sellingOff ? null : seller.data} services={services.data?.services ?? null} earnings={earnings.data} notSelling={sellingOff} />
      </div>
      <NeedsYou alerts={alerts.data?.alerts ?? null} err={alerts.err} catalog={cat.data} onChanged={alerts.reload} />
      {status && <NodeSettings status={status} onSaved={reloadAll} />}
    </MarketplacePage>
  );
}
