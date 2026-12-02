// What Browse's lists and pages share: a price in its unit with its USD at
// the reference rate, a seller's availability and name, a model's
// provenance, where one seller's price stands against the others', the next
// epoch's price, the way back up the page, and "Add to plan".
import React from 'react';
import { ChevronRight, Cloud, ShieldCheck } from 'lucide-react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy } from '../../copy.generated.js';
import type { Fx, Offer, Service } from '../../api/types.js';
import { fmtMicro, fmtPrice, modelName, usdOf, usdPerMillion, type PriceUnit } from '../../amounts.js';
import { sellerName, useMarketplaceNav } from '../../shared.js';
import { useMarketplaceDraftStore } from '../../draftStore.js';

/** `0.6 µTRAC/tok` and, with a reference rate, `~$0.17/1M · reference rate`. */
export function PriceLine({ min, max, fx }: { min: string; max?: string; fx: Fx }): React.ReactElement {
  const lo = fmtMicro(min);
  const hi = max !== undefined ? fmtMicro(max) : lo;
  const usdLo = usdPerMillion(min, fx.tracUsd);
  const usdHi = max !== undefined ? usdPerMillion(max, fx.tracUsd) : usdLo;
  return (
    <>
      <span className="mkt-mono mkt-sec" data-copy="catalog.price.micro">{copy('catalog.price.micro', { micro: lo === hi ? lo : `${lo}–${hi}`, unit: 'tok' })}</span>
      {usdLo !== null && <>{' '}<span className="mkt-muted mkt-xs" data-copy="catalog.fx.reference">{copy('catalog.fx.reference', { usd: usdLo === usdHi ? usdLo : `${usdLo}–${usdHi}` })}</span></>}
    </>
  );
}

/** A price in its unit with its USD: `0.3 µTRAC/tok ~$0.08/1M`, `0.02 TRAC/call ~$0.0056 per call`; `from` when sellers' prices differ. */
export function UnitPrice({ price, unit, fx, from = false }: { price: string; unit: PriceUnit; fx: Fx; from?: boolean }): React.ReactElement {
  const key = unit === 'call' ? (from ? 'browse.price.call.from' : 'price.call') : (from ? 'browse.price.token.from' : 'price.token');
  const usd = unit === 'call' ? usdOf(price, fx.tracUsd) : usdPerMillion(price, fx.tracUsd);
  return (
    <span className="mkt-fork mkt-nowrap">
      <span className="mkt-mono mkt-sec" data-copy={key}>{copy(key, { price: fmtPrice(price, unit) })}</span>
      {usd !== null && <span className="mkt-muted mkt-xs" data-copy={unit === 'call' ? 'browse.usd.call' : 'browse.usd.token'}>{copy(unit === 'call' ? 'browse.usd.call' : 'browse.usd.token', { usd })}</span>}
    </span>
  );
}

/** A seller's availability as this node last saw it. */
export function SellerChip({ available }: { available: boolean | null }): React.ReactElement {
  if (available === true) return <Badge tone="success" data-copy="catalog.online">{copy('catalog.online')}</Badge>;
  if (available === false) return <Badge tone="danger" data-copy="catalog.unavailable.seller">{copy('catalog.unavailable.seller')}</Badge>;
  return <Badge tone="warning" data-copy="catalog.unquoted">{copy('catalog.unquoted')}</Badge>;
}

export function ProvBadge({ offers }: { offers: Offer[] }): React.ReactElement {
  const pinned = offers.length > 0 && offers.every((o) => o.provenance === 'weights-pinned');
  return (
    <span className="mkt-sm mkt-prov" data-copy={pinned ? 'prov.pinned' : 'prov.claimed'} title={copy(pinned ? 'prov.pinned.tip' : 'prov.claimed.tip')}>
      {pinned ? <><ShieldCheck size={12} aria-hidden /> {copy('prov.pinned')}</> : <><Cloud size={12} aria-hidden /> {copy('prov.claimed')}</>}
    </span>
  );
}

/** A seller as its own name and its number, `hermes-core #31`, since names are the sellers' own; `seller 31` without one. */
export const sellerLabel = (identityId: number, name?: string | null): string => (name ? copy('seller.named', { name, id: identityId }) : sellerName(identityId));

/** A service's name: a call service's own, a model's from its URN. */
export const serviceName = (s: Pick<Service, 'label' | 'call'> | undefined, fallback = ''): string => (s ? s.call?.name ?? modelName(s.label) : fallback);

export const unitOf = (s: Pick<Service, 'unit' | 'call'>): PriceUnit => (s.unit ?? (s.call ? 'call' : 'token'));

/** A saved query or a program sells answers over a seller's context graph; anything else here is a model. */
export const isKnowledge = (s: Pick<Service, 'call' | 'unit' | 'serviceClass'>): boolean => !!s.call || s.unit === 'call';

/** Where one offer's price stands against the other sellers' of the same service this epoch. */
export function Standing({ offer, offers }: { offer: Offer; offers: Offer[] }): React.ReactElement | null {
  if (offers.length < 2) return <span className="mkt-muted mkt-xs" data-copy="browse.standing.only">{copy('browse.standing.only')}</span>;
  const prices = offers.map((o) => BigInt(o.pricePerUnit));
  const min = prices.reduce((a, b) => (b < a ? b : a));
  const mine = BigInt(offer.pricePerUnit);
  if (mine === min) return <span className="mkt-xs mkt-tone-success" data-copy="browse.standing.cheapest">{copy('browse.standing.cheapest', { n: offers.length })}</span>;
  const pct = min > 0n ? Number(((mine - min) * 1000n) / min) / 10 : 0;
  return <span className="mkt-muted mkt-xs" data-copy="browse.standing.over">{copy('browse.standing.over', { pct: Number.isInteger(pct) ? pct : pct.toFixed(1) })}</span>;
}

/** The next epoch's price, where it differs from this one's: every offer names one, the same when the price stays. */
export function NextPrice({ offer }: { offer: Offer }): React.ReactElement | null {
  const next = offer.nextPricePerUnit;
  if (!next || next === offer.pricePerUnit) return null;
  if (offer.unit === 'call') return <span className="mkt-muted mkt-xs" data-copy="browse.next.call"> · {copy('browse.next.call', { price: fmtPrice(next, 'call') })}</span>;
  return <span className="mkt-muted mkt-xs" data-copy="model.next.epoch"> · {copy('model.next.epoch', { price: fmtMicro(next) })}</span>;
}

/** Back up the page: Browse › Services (or Sellers) › this one. */
export function Crumbs({ trail, onBack, here }: {
  trail: ReadonlyArray<{ key: 'browse.crumb.services' | 'browse.crumb.sellers'; onClick: () => void }>;
  onBack: () => void;
  here: string;
}): React.ReactElement {
  return (
    <nav className="mkt-crumbs" aria-label={copy('browse.crumbs')} data-testid="mkt-crumbs">
      <button type="button" className="mkt-sellerlink" data-copy="browse.crumb.browse" data-testid="mkt-crumb-browse" onClick={onBack}>{copy('browse.crumb.browse')}</button>
      {trail.map((t) => (
        <React.Fragment key={t.key}>
          <ChevronRight size={12} aria-hidden />
          <button type="button" className="mkt-sellerlink" data-copy={t.key} onClick={t.onClick}>{copy(t.key)}</button>
        </React.Fragment>
      ))}
      <ChevronRight size={12} aria-hidden />
      <span className="mkt-sec" aria-current="page" data-copy="_data">{here}</span>
    </nav>
  );
}

/** "Add to plan": the service goes to Plans' composer, which saves it from the next epoch on. */
export function useAddToPlan(): (serviceId: string) => void {
  const askPlans = useMarketplaceDraftStore((s) => s.askPlans);
  const go = useMarketplaceNav();
  return (serviceId) => { askPlans({ kind: 'compose', serviceId }); go('plans', 'epoch'); };
}
