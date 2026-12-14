// Operate › Services: every service this node sells, models and call
// services (saved queries and Graph Computer programs) alike. Each row says
// whether it is listed and why not, the backend's state, its price from epoch
// to epoch and where it stands against the other sellers, and carries the
// actions that change it. Add a service opens the six steps. A service or a
// change saved to the node config that applies once the node restarts says
// so; backend checks and publishing retries count from when it last started.
import React, { useState } from 'react';
import { Card } from '../../../components/ds/Card.js';
import { Plus, RefreshCw } from 'lucide-react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy, type CopyKey } from '../../copy.generated.js';
import { pendingApi } from '../../api/pending-client.js';
import type { MarketplaceStatus, SellerService } from '../../api/pending-types.js';
import { fmtHex, fmtTime } from '../../amounts.js';
import { ErrorCard, useLoad } from '../../shared.js';
import { useMarketplaceNav } from '../../navigation.js';
import { fmtAt } from '../../amounts.js';
import { ItemRow, type ItemTone as Tone } from '../../../components/ds/ItemRow.js';
import { AskButton, AskConsequence, type Ask } from '../../parts/Confirm.js';
import { priceText } from '../../parts/price.js';
import { ServiceEditor, ViewOffer, type SavedLine } from './ServiceEditor.js';
import { AddService } from './AddService.js';
import { rereadStatus } from '../../parts/status.js';

type Panel = { kind: 'edit' | 'offer'; serviceId: string } | null;
type Notice = { key: CopyKey; vars: Record<string, string | number> };

/** The row's state, one word for tests and styles: saved to start after a restart, listed, not listed, paused, withdrawn. */
function stateOf(s: SellerService): 'saved' | 'listed' | 'not-listed' | 'paused' | 'withdrawn' {
  if (s.waitsForRestart) return 'saved';
  if (s.listing?.withdrawn) return 'withdrawn';
  if (s.paused) return 'paused';
  return s.listing?.listed ? 'listed' : 'not-listed';
}

function toneOf(s: SellerService): Tone {
  const st = stateOf(s);
  if (st === 'saved') return 'pending';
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
  if (s.kind === 'model' && s.capacity === null) return copy(s.tools ? 'services.line.model.tools.nolimit' : 'services.line.model.nolimit', { host: s.backend.host });
  if (s.kind === 'model') return copy(s.tools ? 'services.line.model.tools' : 'services.line.model', { host: s.backend.host, n: s.capacity ?? 0 });
  const secs = Math.round((s.timeoutMs ?? 0) / 1000);
  if (s.kind === 'catalog-query') return copy('services.line.query', { graph: s.contextGraphId ?? '—', n: s.capacity ?? '—', s: secs, rows: (s.maxRows ?? 0).toLocaleString('en-US') });
  return copy('services.line.program', { graph: s.contextGraphId ?? '—', who: fmtHex(s.invokeAs), n: s.capacity ?? '—', s: secs });
}

/** The price this epoch, the next one where it changes, and where it stands against the other sellers. */
function priceLine(s: SellerService, next: number): string {
  const unit = s.unit;
  const now = priceText(s.price, unit);
  const changes = s.nextPrice !== s.price;
  const head = changes ? copy(s.standing ? 'services.price.change' : 'services.price.change.once', { now, next: priceText(s.nextPrice, unit), n: next }) : now;
  const position = s.others === null ? copy('services.position.unknown') : s.others.length === 0 ? copy('services.position.only')
    : BigInt(s.price) <= BigInt(s.others[0]!.price) ? copy('services.position.cheapest', { n: s.others.length + 1 })
      : copy('services.position.other', { seller: s.others[0]!.seller, price: priceText(s.others[0]!.price, unit) });
  const demand = s.demand.calls === 0 ? copy('services.demand.none')
    : copy(s.demand.buyers === 1 ? 'services.demand.one' : 'services.demand', { calls: s.demand.calls.toLocaleString('en-US'), buyers: s.demand.buyers });
  return `${head}, ${position}, ${demand}`;
}

export function ServicesPanel({ status, addOpen, setAddOpen }: { status: MarketplaceStatus | null; addOpen: boolean; setAddOpen: (open: boolean) => void }): React.ReactElement {
  const list = useLoad(() => pendingApi.services());
  const go = useMarketplaceNav();
  const [panel, setPanel] = useState<Panel>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** The ask whose consequence a row shows under itself, by its testId. */
  const [asking, setAsking] = useState<string | null>(null);
  const [err, setErr] = useState<{ id: string; err: unknown } | null>(null);
  const [notice, setNotice] = useState<Notice[] | null>(null);
  const epoch = status?.epoch ?? list.data?.epoch ?? 0;
  const next = epoch + 1;
  const act = (id: string, run: () => Promise<unknown>, done?: { key: CopyKey; vars: Record<string, string | number> }) => {
    if (busy) return;
    setBusy(id); setErr(null); setNotice(null);
    run().then(() => { list.reload(); if (done) setNotice([done]); }).catch((e: unknown) => setErr({ id, err: e })).finally(() => setBusy(null));
  };

  /** What a service's row can ask about in its state: withdrawing a paused one, pausing a listed one. */
  const asksOf = (s: SellerService): { withdraw?: Ask; pause?: Ask } => {
    const st = stateOf(s);
    if (st === 'paused') {
      return { withdraw: { testId: `mkt-svc-withdraw-${s.serviceId}`, label: 'services.withdraw', confirm: 'services.withdraw.yes', consequence: 'services.withdraw.consequence', vars: { name: s.name },
        run: () => act(s.serviceId, () => pendingApi.withdrawService(s.serviceId), { key: 'services.withdrawn.done', vars: { name: s.name } }) } };
    }
    if (st === 'withdrawn' || st === 'saved' || st === 'not-listed') return {};
    return { pause: { tone: 'secondary', testId: `mkt-svc-pause-${s.serviceId}`, label: 'services.pause', confirm: 'services.pause.yes', consequence: 'services.pause.consequence',
      vars: { name: s.name, n: s.listing?.validUntilEpoch ?? '—' }, run: () => act(s.serviceId, () => pendingApi.pauseService(s.serviceId)) } };
  };
  /** An ask's button, left out while its consequence shows under the row. */
  const askButton = (ask: Ask | undefined, b: boolean) => (ask && asking !== ask.testId ? <AskButton ask={ask} busy={b} onAsk={() => setAsking(ask.testId)} /> : null);
  const belowOf = (s: SellerService): React.ReactNode => {
    const ask = Object.values(asksOf(s)).find((a) => a.testId === asking);
    return ask ? <AskConsequence ask={ask} onDone={() => setAsking(null)} /> : undefined;
  };

  const actionsOf = (s: SellerService): React.ReactNode => {
    const st = stateOf(s);
    const b = busy === s.serviceId;
    const asks = asksOf(s);
    const edit = <button type="button" className="ds-btn" data-testid={`mkt-svc-edit-${s.serviceId}`} data-copy="services.edit" onClick={() => setPanel({ kind: 'edit', serviceId: s.serviceId })}>{copy('services.edit')}</button>;
    const check = <button type="button" className="ds-btn" data-testid={`mkt-svc-check-${s.serviceId}`} data-copy="ov.alert.check" disabled={b} onClick={() => act(s.serviceId, () => pendingApi.checkService(s.serviceId))}><RefreshCw size={14} aria-hidden="true" />{copy('ov.alert.check')}</button>;
    if (st === 'withdrawn' || st === 'saved') return null;
    if (st === 'paused') {
      return (
        <>
          {s.backend.state === 'down' && check}
          <button type="button" className="ds-btn" data-testid={`mkt-svc-resume-${s.serviceId}`} data-copy="services.resume" disabled={b} onClick={() => act(s.serviceId, () => pendingApi.resumeService(s.serviceId))}>{copy('services.resume')}</button>
          {askButton(asks.withdraw, b)}
        </>
      );
    }
    if (st === 'not-listed') {
      return (
        <>
          {s.listing?.problem === 'no-trac' && <button type="button" className="ds-btn" data-testid={`mkt-svc-addtrac-${s.serviceId}`} data-copy="ov.alert.addtrac" onClick={() => go('operate', 'wallets')}>{copy('ov.alert.addtrac')}</button>}
          <button type="button" className="ds-btn" data-testid={`mkt-svc-publish-${s.serviceId}`} data-copy="services.publish" disabled={b} onClick={() => act(s.serviceId, () => pendingApi.publishService(s.serviceId), { key: 'services.publish.done', vars: { name: s.name } })}><RefreshCw size={14} aria-hidden="true" />{copy('services.publish')}</button>
          {edit}
        </>
      );
    }
    return (
      <>
        {s.backend.state === 'down' && check}
        {edit}
        {askButton(asks.pause, b)}
        <button type="button" className="ds-btn" data-testid={`mkt-svc-offer-${s.serviceId}`} data-copy="services.offer" onClick={() => setPanel(panel?.kind === 'offer' && panel.serviceId === s.serviceId ? null : { kind: 'offer', serviceId: s.serviceId })}>{copy('services.offer')}</button>
      </>
    );
  };

  const reasonOf = (s: SellerService): React.ReactNode => {
    const st = stateOf(s);
    if (st === 'saved') return <span data-copy="services.saved.body">{copy('services.saved.body', { n: next })}</span>;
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
      {addOpen && (
        <AddService status={status} onClose={() => setAddOpen(false)} onAdded={(s) => {
          setAddOpen(false); list.reload(); rereadStatus();
          setNotice([{ key: s.waitsForRestart ? 'services.added.restart' : s.listing?.listed ? 'services.added' : 'services.added.unlisted', vars: { name: s.name, n: next } }]);
        }} />
      )}
      <Card data-testid="mkt-services">
        <div className="mkt-cardhead">
          <h2 data-copy="services.title">{copy('services.title')}</h2>
          {!addOpen && <button type="button" className="ds-btn ds-primary" data-testid="mkt-services-add" data-copy="services.add" onClick={() => setAddOpen(true)}><Plus size={14} aria-hidden="true" />{copy('services.add')}</button>}
        </div>
        <p className="mkt-muted mkt-xs" data-copy="services.note">{copy('services.note', { next })} {copy('services.memory.note')}</p>
        {notice && notice.length > 0 && (
          <div className="mkt-yours" role="status" data-testid="mkt-services-notice">
            {notice.map((n) => <span key={n.key} data-copy={n.key}>{copy(n.key, n.vars)} </span>)}
          </div>
        )}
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
                    {s.kind !== 'model' && <Badge tone="neutral" data-copy={KIND_KEY[s.kind]}>{copy(KIND_KEY[s.kind])}</Badge>}
                    {st === 'saved' && <Badge tone="muted" data-copy="services.saved.tag">{copy('services.saved.tag')}</Badge>}
                    {st === 'listed' && <Badge tone="success" data-copy="services.listed">{copy('services.listed', { n: s.listing?.validUntilEpoch ?? '—' })}</Badge>}
                    {st === 'not-listed' && <Badge tone="danger" data-copy="services.notlisted">{copy('services.notlisted')}</Badge>}
                    {st === 'paused' && <Badge tone="muted" data-copy="services.paused">{copy('services.paused')}</Badge>}
                    {st === 'withdrawn' && <Badge tone="muted" data-copy="services.withdrawn.tag">{copy('services.withdrawn.tag')}</Badge>}
                    {st === 'saved' ? null : s.backend.state === 'up'
                      ? <span className="mkt-yours" data-copy="operate.connector.up">{copy('operate.connector.up')}</span>
                      : <Badge tone="danger" data-copy="operate.connector.down">{copy('operate.connector.down')}</Badge>}
                  </>
                )}
                reason={reasonOf(s)}
                actions={actionsOf(s)}
                below={belowOf(s)}>
                <span className="mkt-muted mkt-xs" data-copy="_data">{describe(s)}{s.backend.state === 'down' && s.backend.lastAnsweredAt ? `, ${copy('services.lastanswered', { t: fmtTime(s.backend.lastAnsweredAt) })}` : ''}</span>
                <span className="mkt-figure mkt-sec" data-testid={`mkt-svc-price-${s.serviceId}`} data-copy="_data">{priceLine(s, next)}</span>
                {s.listing?.message && st === 'not-listed' ? <span className="mkt-muted mkt-xs" data-copy="_data">{s.listing.message}</span> : null}
                {s.pendingSettings ? <span className="mkt-muted mkt-xs" data-testid={`mkt-svc-pending-${s.serviceId}`} data-copy="services.pending.line">{copy('services.pending.line')}</span> : null}
              </ItemRow>
              {err?.id === s.serviceId ? <ErrorCard err={err.err} /> : null}
              {panel?.serviceId === s.serviceId && panel.kind === 'edit' && (
                <ServiceEditor service={s} status={status} onClose={() => setPanel(null)} onSaved={(lines: SavedLine[]) => { setPanel(null); list.reload(); rereadStatus(); setNotice(lines); }} />
              )}
              {panel?.serviceId === s.serviceId && panel.kind === 'offer' && <ViewOffer service={s} onClose={() => setPanel(null)} signedAt={s.offer?.signedAt ? fmtAt(s.offer.signedAt) : '—'} />}
            </React.Fragment>
          );
        })}
      </Card>
    </>
  );
}
