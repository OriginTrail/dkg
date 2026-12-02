// Operate › Services: every service this node sells, models and call
// services (saved queries and Graph Computer programs) alike. Each row says
// whether it is listed and why not, the backend's state, its price from epoch
// to epoch and where it stands against the other sellers, and carries the
// actions that change it. Add a service opens the six steps.
import React, { useState } from 'react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy, type CopyKey } from '../../copy.generated.js';
import { pendingApi } from '../../api/pending-client.js';
import type { MarketplaceStatus, SellerService } from '../../api/pending-types.js';
import { fmtHex, fmtTime } from '../../amounts.js';
import { ErrorCard, useLoad, useMarketplaceNav } from '../../shared.js';
import { fmtAt } from '../../amounts.js';
import { ItemRow, type Tone } from '../../parts/Item.js';
import { DestructiveAction } from '../../parts/Confirm.js';
import { priceText } from '../../parts/price.js';
import { ServiceEditor, ViewOffer } from './ServiceEditor.js';
import { AddService } from './AddService.js';

type Panel = { kind: 'edit' | 'offer'; serviceId: string } | null;

/** The row's state, one word for tests and styles: listed, not listed, paused, withdrawn. */
function stateOf(s: SellerService): 'listed' | 'not-listed' | 'paused' | 'withdrawn' {
  if (s.listing?.withdrawn) return 'withdrawn';
  if (s.paused) return 'paused';
  return s.listing?.listed ? 'listed' : 'not-listed';
}

function toneOf(s: SellerService): Tone {
  const st = stateOf(s);
  if (st === 'not-listed' || s.backend.state === 'down') return 'danger';
  if (st === 'paused' || st === 'withdrawn') return 'pending';
  return 'success';
}

const KIND_KEY: Record<SellerService['kind'], CopyKey> = { model: 'services.kind.model', 'catalog-query': 'services.kind.query', 'graph-operation': 'services.kind.program' };
const PROBLEM_KEY: Record<string, CopyKey> = {
  'no-trac': 'services.problem.no-trac', 'not-core-node': 'services.problem.not-core-node', 'not-admitted': 'services.problem.not-admitted',
  'no-ack-quorum': 'services.problem.no-ack-quorum', 'graph-not-registered': 'services.problem.graph-not-registered',
  'catalog-pending': 'services.problem.catalog-pending', expired: 'services.problem.expired', error: 'services.problem.error',
};

/** What a service is and how it runs, in one line. */
function describe(s: SellerService): string {
  if (s.kind === 'model') return copy(s.tools ? 'services.line.model.tools' : 'services.line.model', { host: s.backend.host, n: s.capacity });
  const secs = Math.round((s.timeoutMs ?? 0) / 1000);
  if (s.kind === 'catalog-query') return copy('services.line.query', { graph: s.contextGraphId ?? '—', n: s.capacity, s: secs, rows: (s.maxRows ?? 0).toLocaleString('en-US') });
  return copy('services.line.program', { graph: s.contextGraphId ?? '—', who: fmtHex(s.invokeAs), n: s.capacity, s: secs });
}

/** The price this epoch, the next one where it changes, and where it stands against the other sellers. */
function priceLine(s: SellerService, next: number): string {
  const unit = s.unit;
  const now = priceText(s.price, unit);
  const changes = s.nextPrice !== s.price;
  const head = changes ? copy(s.standing ? 'services.price.change' : 'services.price.change.once', { now, next: priceText(s.nextPrice, unit), n: next }) : now;
  const position = s.others.length === 0 ? copy('services.position.only')
    : BigInt(s.price) <= BigInt(s.others[0]!.price) ? copy('services.position.cheapest', { n: s.others.length + 1 })
      : copy('services.position.other', { seller: s.others[0]!.seller, price: priceText(s.others[0]!.price, unit) });
  const demand = s.demand.calls === 0 ? copy('services.demand.none')
    : copy(s.demand.buyers === 1 ? 'services.demand.one' : 'services.demand', { calls: s.demand.calls.toLocaleString('en-US'), buyers: s.demand.buyers });
  return `${head} · ${position} · ${demand}`;
}

export function ServicesPanel({ status, addOpen, setAddOpen }: { status: MarketplaceStatus | null; addOpen: boolean; setAddOpen: (open: boolean) => void }): React.ReactElement {
  const list = useLoad(() => pendingApi.services());
  const go = useMarketplaceNav();
  const [panel, setPanel] = useState<Panel>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<{ id: string; err: unknown } | null>(null);
  const [notice, setNotice] = useState<{ key: CopyKey; vars: Record<string, string | number> } | null>(null);
  const epoch = status?.epoch ?? list.data?.epoch ?? 0;
  const next = epoch + 1;
  const act = (id: string, run: () => Promise<unknown>, done?: { key: CopyKey; vars: Record<string, string | number> }) => {
    if (busy) return;
    setBusy(id); setErr(null); setNotice(null);
    run().then(() => { list.reload(); if (done) setNotice(done); }).catch((e: unknown) => setErr({ id, err: e })).finally(() => setBusy(null));
  };

  const actionsOf = (s: SellerService): React.ReactNode => {
    const st = stateOf(s);
    const b = busy === s.serviceId;
    const edit = <button type="button" className="ds-btn" data-testid={`mkt-svc-edit-${s.serviceId}`} data-copy="services.edit" onClick={() => setPanel({ kind: 'edit', serviceId: s.serviceId })}>{copy('services.edit')}</button>;
    const check = <button type="button" className="ds-btn" data-testid={`mkt-svc-check-${s.serviceId}`} data-copy="ov.alert.check" disabled={b} onClick={() => act(s.serviceId, () => pendingApi.checkService(s.serviceId))}>{copy('ov.alert.check')}</button>;
    const withdraw = (
      <DestructiveAction testId={`mkt-svc-withdraw-${s.serviceId}`} label="services.withdraw" confirm="services.withdraw.yes" consequence="services.withdraw.consequence" vars={{ name: s.name }} busy={b}
        onConfirm={() => act(s.serviceId, () => pendingApi.withdrawService(s.serviceId), { key: 'services.withdrawn.done', vars: { name: s.name } })} />
    );
    if (st === 'withdrawn') return null;
    if (st === 'paused') {
      return (
        <>
          {s.backend.state === 'down' && check}
          <button type="button" className="ds-btn" data-testid={`mkt-svc-resume-${s.serviceId}`} data-copy="services.resume" disabled={b} onClick={() => act(s.serviceId, () => pendingApi.resumeService(s.serviceId))}>{copy('services.resume')}</button>
          {withdraw}
        </>
      );
    }
    if (st === 'not-listed') {
      return (
        <>
          {s.listing?.problem === 'no-trac' && <button type="button" className="ds-btn" data-testid={`mkt-svc-addtrac-${s.serviceId}`} data-copy="ov.alert.addtrac" onClick={() => go('operate', 'wallets')}>{copy('ov.alert.addtrac')}</button>}
          <button type="button" className="ds-btn" data-testid={`mkt-svc-publish-${s.serviceId}`} data-copy="services.publish" disabled={b} onClick={() => act(s.serviceId, () => pendingApi.publishService(s.serviceId), { key: 'services.publish.done', vars: { name: s.name } })}>{copy('services.publish')}</button>
          {edit}
        </>
      );
    }
    return (
      <>
        {s.backend.state === 'down' && check}
        {edit}
        <DestructiveAction tone="secondary" testId={`mkt-svc-pause-${s.serviceId}`} label="services.pause" confirm="services.pause.yes" consequence="services.pause.consequence"
          vars={{ name: s.name, n: s.listing?.validUntilEpoch ?? '—' }} busy={b} onConfirm={() => act(s.serviceId, () => pendingApi.pauseService(s.serviceId))} />
        <button type="button" className="ds-btn" data-testid={`mkt-svc-offer-${s.serviceId}`} data-copy="services.offer" onClick={() => setPanel(panel?.kind === 'offer' && panel.serviceId === s.serviceId ? null : { kind: 'offer', serviceId: s.serviceId })}>{copy('services.offer')}</button>
      </>
    );
  };

  const reasonOf = (s: SellerService): React.ReactNode => {
    const st = stateOf(s);
    if (st === 'not-listed') {
      const key = s.listing?.problem ? PROBLEM_KEY[s.listing.problem] ?? 'services.problem.error' : 'services.problem.none';
      return <span data-copy={key}>{copy(key)}{s.listing?.retryAt ? ` ${copy('services.retry', { t: fmtTime(s.listing.retryAt) })}` : ''}</span>;
    }
    if (st === 'withdrawn') return <span data-copy="services.withdrawn">{copy('services.withdrawn')}</span>;
    if (st === 'paused') return <span data-copy="services.paused.body">{copy('services.paused.body', { n: s.listing?.validUntilEpoch ?? '—' })}</span>;
    if (s.backend.state === 'down') return <span data-copy="services.down.body">{copy('services.down.body')}</span>;
    return null;
  };

  return (
    <>
      {addOpen && <AddService status={status} onClose={() => setAddOpen(false)} onAdded={(s) => { setAddOpen(false); list.reload(); setNotice({ key: s.listing?.listed ? 'services.added' : 'services.added.unlisted', vars: { name: s.name, n: next } }); }} />}
      <div className="ds-card mkt-card" data-testid="mkt-services">
        <div className="mkt-cardhead">
          <h2 data-copy="services.title">{copy('services.title')}</h2>
          {!addOpen && <button type="button" className="ds-btn ds-primary" data-testid="mkt-services-add" data-copy="services.add" onClick={() => setAddOpen(true)}>{copy('services.add')}</button>}
        </div>
        <p className="mkt-muted mkt-xs" data-copy="services.note">{copy('services.note', { next })}</p>
        {notice && <div className="mkt-yours" role="status" data-testid="mkt-services-notice" data-copy={notice.key}>{copy(notice.key, notice.vars)}</div>}
        {list.err && !list.data ? <ErrorCard err={list.err} onRetry={list.reload} /> : null}
        {list.data && list.data.services.length === 0 && <div className="mkt-muted mkt-sm" data-copy="services.none">{copy('services.none')}</div>}
        {list.data?.services.map((s) => {
          const st = stateOf(s);
          return (
            <React.Fragment key={s.serviceId}>
              <ItemRow tone={toneOf(s)} testId={`mkt-svc-${s.serviceId}`} state={st}
                title={<strong title={s.target} data-copy="_data">{s.name}</strong>}
                status={(
                  <>
                    {s.kind !== 'model' && <Badge tone="neutral" size="sm" data-copy={KIND_KEY[s.kind]}>{copy(KIND_KEY[s.kind])}</Badge>}
                    {st === 'listed' && <Badge tone="success" data-copy="services.listed">{copy('services.listed', { n: s.listing?.validUntilEpoch ?? '—' })}</Badge>}
                    {st === 'not-listed' && <Badge tone="danger" data-copy="services.notlisted">{copy('services.notlisted')}</Badge>}
                    {st === 'paused' && <Badge tone="muted" data-copy="services.paused">{copy('services.paused')}</Badge>}
                    {st === 'withdrawn' && <Badge tone="muted" data-copy="services.withdrawn.tag">{copy('services.withdrawn.tag')}</Badge>}
                    {s.backend.state === 'up'
                      ? <span className="mkt-yours" data-copy="operate.connector.up">{copy('operate.connector.up')}</span>
                      : <Badge tone="danger" data-copy="operate.connector.down">{copy('operate.connector.down')}</Badge>}
                  </>
                )}
                reason={reasonOf(s)}
                actions={actionsOf(s)}>
                <span className="mkt-muted mkt-xs" data-copy="_data">{describe(s)}{s.backend.state === 'down' && s.backend.lastAnsweredAt ? ` · ${copy('services.lastanswered', { t: fmtTime(s.backend.lastAnsweredAt) })}` : ''}</span>
                <span className="mkt-mono mkt-xs mkt-sec" data-testid={`mkt-svc-price-${s.serviceId}`} data-copy="_data">{priceLine(s, next)}</span>
                {s.listing?.message && st === 'not-listed' ? <span className="mkt-muted mkt-xs mkt-mono" data-copy="_data">{s.listing.message}</span> : null}
              </ItemRow>
              {err?.id === s.serviceId ? <ErrorCard err={err.err} /> : null}
              {panel?.serviceId === s.serviceId && panel.kind === 'edit' && (
                <ServiceEditor service={s} status={status} onClose={() => setPanel(null)} onSaved={(key, vars) => { setPanel(null); list.reload(); setNotice({ key, vars }); }} />
              )}
              {panel?.serviceId === s.serviceId && panel.kind === 'offer' && <ViewOffer service={s} onClose={() => setPanel(null)} signedAt={s.offer?.signedAt ? fmtAt(s.offer.signedAt) : '—'} />}
            </React.Fragment>
          );
        })}
      </div>
    </>
  );
}
