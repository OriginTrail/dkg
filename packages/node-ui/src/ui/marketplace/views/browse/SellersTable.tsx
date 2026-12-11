// The sellers this epoch: Core nodes with stake, each as its own name and
// its number, with what now matters about it: whether it answers, how many
// services it sells, its stake, its operator fee and what it landed in the
// last ended epoch. A node that does not report those yet shows the sellers
// from its catalog, and says what is missing.
import React from 'react';
import { Card } from '../../../components/ds/Card.js';
import { copy } from '../../copy.generated.js';
import { fmtTracGrouped, fmtTrac } from '../../amounts.js';
import { SellerChip, sellerLabel } from './bits.js';
import type { SellerRow } from './listing.js';

const pct = (bps: number) => (bps / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });

export function SellersTable({ rows, epoch, partial, servicesOf, onOpen }: {
  rows: SellerRow[];
  epoch: number;
  /** The node gave no seller summaries: stake, fee and landing are unknown here. */
  partial: boolean;
  /** How many services of this epoch's catalog a seller offers. */
  servicesOf: (identityId: number) => number;
  onOpen: (identityId: number) => void;
}): React.ReactElement {
  return (
    <Card data-testid="mkt-sellers">
      {rows.length === 0 ? <div className="mkt-muted mkt-sm" data-copy="catalog.empty.sellers">{copy('catalog.empty.sellers')}</div> : (
        <div className="ds-table-scroll">
          <table className="data-table ds-table-pin mkt-rows">
            <thead><tr>
              <th data-copy="browse.col.seller">{copy('browse.col.seller')}</th>
              <th data-copy="browse.col.status">{copy('browse.col.status')}</th>
              <th className="ds-num" data-copy="browse.col.services">{copy('browse.col.services')}</th>
              <th className="ds-num" data-copy="browse.col.stake">{copy('browse.col.stake')}</th>
              <th className="ds-num" data-copy="browse.col.fee">{copy('browse.col.fee')}</th>
              <th className="ds-num" data-copy="browse.col.landed">{copy('browse.col.landed', { n: epoch - 1 })}</th>
            </tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.identityId} data-testid={`mkt-seller-${r.identityId}`} data-state={r.available === true ? 'ok' : r.available === false ? 'unreachable' : 'unquoted'}>
                  <td>
                    <button type="button" className="ds-btn ds-link" data-testid={`mkt-open-seller-row-${r.identityId}`} data-copy="_data" onClick={() => onOpen(r.identityId)}>
                      <strong>{sellerLabel(r.identityId, r.name)}</strong>
                    </button>
                    {r.summary?.thisNode && <>{' '}<span className="mkt-muted mkt-xs" data-copy="browse.thisnode">{copy('browse.thisnode')}</span></>}
                  </td>
                  <td><SellerChip available={r.available} /></td>
                  <td className="ds-num">{r.summary?.services ?? servicesOf(r.identityId)}</td>
                  <td className="ds-num" data-copy="ov.trac">{r.summary ? copy('ov.trac', { trac: fmtTracGrouped(r.summary.stake) }) : '—'}</td>
                  <td className="ds-num" data-copy="earn.pct">{r.summary ? copy('earn.pct', { pct: pct(r.summary.operatorFeeBps) }) : '—'}</td>
                  <td className="ds-num" data-copy="ov.trac">{r.summary ? copy('ov.trac', { trac: fmtTrac(r.summary.landedLastEpoch) }) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {partial && rows.length > 0 && <p className="mkt-muted mkt-xs" data-testid="mkt-sellers-partial" data-copy="browse.sellers.partial">{copy('browse.sellers.partial')}</p>}
    </Card>
  );
}
