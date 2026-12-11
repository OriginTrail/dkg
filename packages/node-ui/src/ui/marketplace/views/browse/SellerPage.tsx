// A seller's page: its own name and number, whether it answers, what makes
// it a Core node (profile, sharding table, stake), its operator fee and stake
// factor, what it offers this epoch with where each price stands against the
// other sellers' of that service, and the value it served by epoch.
import React from 'react';
import { copy, type CopyKey } from '../../copy.generated.js';
import { marketplaceApi } from '../../api/client.js';
import type { CatalogAnswer, Storefront } from '../../api/types.js';
import type { SellerSummary } from '../../api/pending-types.js';
import { fmtTrac, fmtTracGrouped } from '../../amounts.js';
import { CoreNodeChecks, ErrorCard, coreNodeBasics, useLoad } from '../../shared.js';
import { Facts } from '../../parts/Item.js';
import { NextPrice, ProvBadge, SellerChip, Standing, UnitPrice, isKnowledge, sellerLabel, serviceName, unitOf } from './bits.js';

const pct = (bps: number) => (bps / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });

function Body({ store, summary, catalog, onService }: { store: Storefront; summary: SellerSummary | null; catalog: CatalogAnswer; onService: (id: string) => void }): React.ReactElement {
  const factor = (Number(BigInt(store.stakeFactor18) / 10n ** 14n) / 10_000).toString();
  const fee = store.operatorFeeBps ?? summary?.operatorFeeBps;
  return (
    <>
      <div className="ds-card mkt-card" data-testid="mkt-store-facts">
        <Facts rows={[
          { key: 'browse.col.stake', value: copy('ov.trac', { trac: fmtTracGrouped(store.gate.stake) }) },
          { key: 'browse.col.fee', value: fee !== undefined ? copy('earn.pct', { pct: pct(fee) }) : copy('browse.unknown') },
          { key: 'browse.fact.factor', value: factor },
          ...(summary ? [{ key: 'browse.fact.landed' as CopyKey, value: copy('ov.trac', { trac: fmtTrac(summary.landedLastEpoch) }) }] : []),
        ]} />
        <p className="mkt-muted mkt-xs" data-copy="gate.core" data-testid="mkt-store-gate">
          <CoreNodeChecks items={[...coreNodeBasics(store.gate), { label: copy('gate.factor', { factor }) }]} />
        </p>
      </div>
      <div className="ds-card mkt-card" data-testid="mkt-store-offers">
        <h2 data-copy="store.offers">{copy('store.offers')}</h2>
        {store.offers.length === 0 && <div className="mkt-muted mkt-xs" data-copy="store.offers.none">{copy('store.offers.none')}</div>}
        {store.offers.map((o) => {
          const svc = catalog.services.find((x) => x.serviceId === o.serviceId);
          const all = svc?.offers ?? [o];
          const unit = svc ? unitOf(svc) : o.unit;
          return (
            <div key={o.serviceId} className="mkt-mhead mkt-prow" data-testid={`mkt-store-offer-${o.serviceId}`}>
              <span className="mkt-item-main">
                <button type="button" className="ds-btn ds-link" data-testid={`mkt-store-open-${o.serviceId}`} data-copy="_data" title={svc?.label} onClick={() => onService(o.serviceId)}>
                  <strong>{serviceName(svc, o.serviceId)}</strong>
                </button>
                <span className="mkt-fork">
                  <UnitPrice price={o.pricePerUnit} unit={unit} fx={catalog.fx} />
                  <Standing offer={o} offers={all} />
                  <NextPrice offer={o} />
                </span>
              </span>
              {svc && isKnowledge(svc)
                ? <span className="mkt-sm mkt-sec" data-copy={svc.call?.kind === 'graph-operation' ? 'browse.kind.program' : 'browse.kind.query'}>{copy(svc.call?.kind === 'graph-operation' ? 'browse.kind.program' : 'browse.kind.query')}</span>
                : <ProvBadge offers={[o]} />}
            </div>
          );
        })}
      </div>
      <div className="ds-card mkt-card">
        <h2 data-copy="store.served">{copy('store.served')}</h2>
        <div className="ds-table-scroll">
          <table className="data-table mkt-rows" data-testid="mkt-store-served">
            <thead><tr><th data-copy="earn.col.epoch">{copy('earn.col.epoch')}</th><th className="ds-num" data-copy="store.col.served">{copy('store.col.served')}</th><th className="ds-num" data-copy="store.col.weighted">{copy('store.col.weighted')}</th></tr></thead>
            <tbody>
              {store.recent.map((r) => (
                <tr key={r.epoch}>
                  <td data-copy="_data">{r.epoch}</td>
                  <td className="ds-num" data-copy="ov.trac">{copy('ov.trac', { trac: fmtTrac(r.servedValue) })}</td>
                  <td className="ds-num" data-copy="ov.trac">{copy('ov.trac', { trac: fmtTrac(r.weightedValue) })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mkt-muted mkt-xs" data-copy="store.note">{copy('store.note')}</p>
      </div>
    </>
  );
}

export function SellerPage({ identityId, summary, catalog, onService }: { identityId: number; summary: SellerSummary | null; catalog: CatalogAnswer; onService: (id: string) => void }): React.ReactElement {
  const s = useLoad(() => marketplaceApi.seller(identityId));
  const name = s.data?.name ?? summary?.name ?? null;
  return (
    <div className="mkt-frame" data-testid="mkt-storefront" data-seller={identityId}>
      <div className="ds-card mkt-card">
        <div className="mkt-cardhead">
          <h2 data-copy="_data">{sellerLabel(identityId, name)}</h2>
          <span className="mkt-fork">
            {summary?.thisNode && <span className="mkt-muted mkt-xs" data-copy="browse.thisnode">{copy('browse.thisnode')}</span>}
            {s.data && <SellerChip available={s.data.available} />}
          </span>
        </div>
        <p className="mkt-muted mkt-xs" data-copy="browse.seller.note">{copy('browse.seller.note')}</p>
        {s.err && !s.data ? <ErrorCard err={s.err} onRetry={s.reload} /> : null}
        {!s.data && !s.err && <div className="mkt-muted" data-copy="state.loading">{copy('state.loading')}</div>}
      </div>
      {s.data && <Body store={s.data} summary={summary} catalog={catalog} onService={onService} />}
    </div>
  );
}
