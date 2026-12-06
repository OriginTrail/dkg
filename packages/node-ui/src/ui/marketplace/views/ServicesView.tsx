// My services (seller): the models this node sells, each with its backend's
// state, whether its offer is listed and why not, and its price: this epoch's,
// which is fixed, and the next one's, which can be set here. What a set price
// does after the next epoch is said as the node says it: a node that reports
// where its next price comes from keeps a set price until it is changed
// (OriginTrail/dkg#4033); one that does not returns to its settings' price
// after one epoch. Below: the Core node checks selling needs and the wallet
// that pays the gas for receipts. Selling switched off is an explicit card.
import { Badge } from '../../components/ds/Badge.js';
import React, { useState } from 'react';
import { copy, type CopyKey } from '../copy.generated.js';
import { isMarketplaceAbsent, isMarketplaceOff, marketplaceApi } from '../api/client.js';
import type { Listing, ListingProblem, Offering, SellerStatus } from '../api/types.js';
import { fmtAt, fmtHex, fmtMicro, modelName, weiOfMicro } from '../amounts.js';
import { CoreNodeChecks, ErrorCard, MarketplacePage, OffCard, coreNodeBasics, relAt, sellerName, useLoad } from '../shared.js';

/** Why an offer is not listed, in plain words. */
const LISTING_PROBLEM: Record<ListingProblem, CopyKey> = {
  'not-core-node': 'operate.listing.not-core-node',
  'not-admitted': 'operate.listing.not-admitted',
  'no-trac': 'operate.listing.no-trac',
  'no-ack-quorum': 'operate.listing.no-ack-quorum',
  'graph-not-registered': 'operate.listing.graph-not-registered',
  'catalog-pending': 'operate.listing.catalog-pending',
  expired: 'operate.listing.expired',
  error: 'operate.listing.error',
};

/** Whether an offering's offer is listed, in one line; the node's own words, if any, beneath it. */
export function ListingLine({ serviceId, listing }: { serviceId: string; listing: Listing }): React.ReactElement {
  // No problem named: not listed yet. A problem this page does not know reads as a failed publish.
  const problemKey: CopyKey = !listing.problem ? 'operate.listing.none' : LISTING_PROBLEM[listing.problem] ?? 'operate.listing.error';
  const state = listing.listed ? 'listed' : listing.withdrawn ? 'withdrawn' : 'not-listed';
  return (
    <div className="mkt-xs" data-testid={`mkt-listing-${serviceId}`} data-state={state} data-problem={listing.problem ?? ''}>
      {state === 'listed' && <span className="mkt-yours" data-copy="operate.listing.listed">{copy('operate.listing.listed', { n: listing.validUntilEpoch ?? '—' })}</span>}
      {state === 'withdrawn' && <span className="mkt-muted" data-copy="operate.listing.withdrawn">{copy('operate.listing.withdrawn')}</span>}
      {state === 'not-listed' && (
        <span className="mkt-errline">
          <span data-copy={problemKey}>{copy(problemKey)}</span>
          {listing.retryAt != null && <span data-copy="operate.listing.retry"> · {copy('operate.listing.retry', { t: fmtAt(listing.retryAt) })}</span>}
        </span>
      )}
      {listing.message && <div className="mkt-muted mkt-mono" data-copy="_data">{listing.message}</div>}
    </div>
  );
}

/** The next epoch's price, in the words that match what the node will do with it. */
function nextPriceLine(o: Offering, next: number): { key: CopyKey; vars: Record<string, string | number> } {
  const vars = { price: fmtMicro(o.nextPrice), n: next };
  if (o.nextPriceSource === 'set') return { key: 'services.next.set', vars };
  if (o.nextPriceSource === 'config') return { key: 'services.next.config', vars };
  return o.nextPrice !== o.price ? { key: 'services.next.once', vars } : { key: 'services.next.same', vars };
}

function OfferingRow({ o0, label, epoch }: { o0: Offering; label: string; epoch: number }): React.ReactElement {
  const [o, setO] = useState(o0);
  const [edit, setEdit] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const wei = weiOfMicro(edit);
  const next = nextPriceLine(o, epoch + 1);
  const setPrice = () => {
    if (!wei || busy) return;
    setBusy(true); setErr(null);
    marketplaceApi.setNextPrice(o.serviceId, wei.toString())
      .then((x) => { setO(x); setEdit(''); })
      .catch(setErr)
      .finally(() => setBusy(false));
  };
  return (
    <div className="mkt-mhead mkt-prow" data-testid={`mkt-ask-${o.serviceId}`} data-connector={o.connector}>
      <span>
        <strong title={o.serviceId} data-copy="_data">{label}</strong>{' '}
        {o.connector === 'up'
          ? <span className="mkt-yours" data-copy="operate.connector.up">{copy('operate.connector.up')}</span>
          : <Badge tone="danger" data-copy="operate.connector.down">{copy('operate.connector.down')}</Badge>}
        {o.listing ? <ListingLine serviceId={o.serviceId} listing={o.listing} /> : null}
        <div className="mkt-sec mkt-xs" data-copy="services.price.now">{copy('services.price.now', { price: fmtMicro(o.price), n: epoch })}</div>
        <div className="mkt-muted mkt-xs" data-testid={`mkt-next-price-${o.serviceId}`} data-copy={next.key}>{copy(next.key, next.vars)}</div>
        {err ? <ErrorCard err={err} onRetry={setPrice}><span className="mkt-muted mkt-xs" data-copy="operate.price.error">{copy('operate.price.error')}</span></ErrorCard> : null}
      </span>
      <span className="mkt-mono mkt-sec mkt-askedit">
        <input className="ds-input mkt-input mkt-input--short" inputMode="decimal" data-testid={`mkt-ask-input-${o.serviceId}`} value={edit} placeholder={fmtMicro(o.nextPrice)}
          aria-label={copy('services.price.label', { model: label })} onChange={(e) => setEdit(e.target.value)} />
        <span data-copy="services.price.unit">{copy('services.price.unit')}</span>
        <button type="button" className="ds-btn" data-testid={`mkt-ask-queue-${o.serviceId}`} data-copy="services.price.cta" onClick={setPrice}
          disabled={!wei || busy} title={!wei ? copy('operate.price.invalid') : undefined}>{busy ? copy('state.working') : copy('services.price.cta')}</button>
      </span>
    </div>
  );
}

/** Selling's requirements, the identity it sells as, and the wallets that pay the gas for receipts. */
export function SellingAs({ s }: { s: SellerStatus }): React.ReactElement {
  return (
    <div className="ds-card mkt-card" data-testid="mkt-selling-as">
      <h2 data-copy="services.as.title">{copy('services.as.title')}</h2>
      <div className="mkt-sec mkt-sm" data-copy="operate.identity">{copy('operate.identity', { id: sellerName(s.identityId, s.name) })}</div>
      <div className="mkt-muted mkt-xs" data-copy="gate.core" data-testid="mkt-operate-gate">
        {/* Not proved yet is pending while the epoch runs, not a failed check, so it has no mark. */}
        <CoreNodeChecks items={[...coreNodeBasics(s.gate),
          s.scoredThisEpoch ? { ok: true, label: copy('operate.proved') } : { label: copy('operate.proved.not') }]} />
      </div>
      {s.wallets.map((w) => (
        <div key={w.address} className="mkt-wallet" data-testid="mkt-ops-wallet">
          <strong data-copy="operate.ops.wallet">{copy('operate.ops.wallet')}</strong>{' '}
          <span className="mkt-mono" data-copy="_data" title={w.address}>{fmtHex(w.address)}</span>{' '}
          <span className="mkt-sec mkt-xs" data-copy="operate.ops.wallet.eth">{copy('operate.ops.wallet.eth', { eth: w.ethEther })}</span>
          <div className="mkt-muted mkt-xs" data-copy="operate.ops.wallet.note">{copy('operate.ops.wallet.note')}</div>
        </div>
      ))}
    </div>
  );
}

export function ServicesView(): React.ReactElement {
  const st = useLoad(() => marketplaceApi.sellerStatus());
  const cat = useLoad(() => marketplaceApi.catalog());
  const label = (id: string) => modelName(cat.data?.services.find((s) => s.serviceId === id)?.label ?? fmtHex(id));

  if (isMarketplaceOff(st.err)) {
    return <MarketplacePage page="services" state="inactive"><OffCard selling testId="mkt-operate-inactive" /></MarketplacePage>;
  }
  if (isMarketplaceAbsent(st.err)) return <MarketplacePage page="services" state="absent"><OffCard absent /></MarketplacePage>;
  if (st.err && !st.data) {
    return (
      <MarketplacePage page="services" state="error">
        <div className="ds-card mkt-card"><div data-copy="operate.error">{copy('operate.error')}</div><ErrorCard err={st.err} onRetry={st.reload} /></div>
      </MarketplacePage>
    );
  }
  if (!st.data) return <MarketplacePage page="services" state="loading"><div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div></MarketplacePage>;
  const s = st.data;
  const setHere = s.offerings.some((o) => o.nextPriceSource !== undefined);
  return (
    <MarketplacePage page="services" state="active" epoch={s.epoch}>
      {st.err ? <ErrorCard err={st.err} onRetry={st.reload} /> : null}
      <div className="ds-card mkt-card" data-testid="mkt-services-list">
        <h2 data-copy="services.title">{copy('services.title')}</h2>
        <div className="mkt-muted mkt-xs" data-copy="services.epoch" data-testid="mkt-ask-cycle">
          {copy('services.epoch', { n: s.epoch, next: s.epoch + 1, t: relAt(s.endsAt) })}
        </div>
        {s.offerings.length === 0 && <div className="mkt-muted mkt-xs" data-copy="operate.services.none">{copy('operate.services.none')}</div>}
        {s.offerings.map((o) => <OfferingRow key={o.serviceId} o0={o} label={label(o.serviceId)} epoch={s.epoch} />)}
        <p className="mkt-muted mkt-xs" data-copy={setHere ? 'services.price.note.stays' : 'services.price.note.once'}>
          {copy(setHere ? 'services.price.note.stays' : 'services.price.note.once', { next: s.epoch + 1 })}
        </p>
      </div>
      <SellingAs s={s} />
    </MarketplacePage>
  );
}
