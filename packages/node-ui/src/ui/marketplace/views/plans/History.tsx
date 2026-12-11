// Plans › History: one statement per epoch, built from this node's receipts
// and the chain: what the plan paid into the pool and from where, what landed
// and counted, what is still held, and what stayed unused; per service and
// seller with the batches; and an export. The reconciliation of this and the
// last epoch follows, receipt by receipt.
import React, { useState } from 'react';
import { Card } from '../../../components/ds/Card.js';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy } from '../../copy.generated.js';
import { pendingApi } from '../../api/pending-client.js';
import { isMarketplaceAbsent } from '../../api/client.js';
import type { Statement } from '../../api/pending-types.js';
import type { CatalogAnswer } from '../../api/types.js';
import { fmtHex, fmtTrac } from '../../amounts.js';
import { ErrorCard, sellerName, useLoad } from '../../shared.js';
import { csvOf, downloadCsv } from '../../parts/exportCsv.js';
import { Reconciliation } from '../../purchase/Ledger.js';
import { nameIn } from '../../parts/names.js';

const sourceName = (s: Statement['source']) => (s?.kind === 'account' ? copy('source.account', { id: s.accountId }) : copy('source.wallet'));

export function HistoryPanel({ catalog }: { catalog: CatalogAnswer }): React.ReactElement {
  const st = useLoad(() => pendingApi.statements());
  const [open, setOpen] = useState<number | null>(null);
  const label = (id: string) => nameIn(catalog.services, id, fmtHex(id));
  const list = st.data?.statements ?? [];
  const exportAll = () => downloadCsv('plan-statements.csv', csvOf(
    ['epoch', 'final', 'source', 'paid_trac', 'value_trac', 'counted_trac', 'held_trac', 'unused_trac', 'calls'],
    list.map((x) => [x.epoch, x.final ? 'yes' : 'no', x.source?.kind === 'account' ? `account ${x.source.accountId}` : 'buyer wallet', x.paidTrac, x.valueTrac, x.countedTrac, x.heldTrac, x.unusedTrac, x.calls]),
  ));
  return (
    <>
      <Card data-testid="mkt-history">
        <div className="mkt-cardhead">
          <h2 data-copy="history.title">{copy('history.title')}</h2>
          {list.length > 0 && <button type="button" className="ds-btn" data-testid="mkt-history-export" data-copy="ctl.export" onClick={exportAll}>{copy('ctl.export')}</button>}
        </div>
        <p className="mkt-muted mkt-xs" data-copy="history.intro">{copy('history.intro')}</p>
        {/* A node without statements says so plainly; the reconciliation below still answers. */}
        {st.err && !st.data && isMarketplaceAbsent(st.err) ? <div className="mkt-muted mkt-sm" data-testid="mkt-history-absent" data-copy="history.absent">{copy('history.absent')}</div> : null}
        {st.err && !st.data && !isMarketplaceAbsent(st.err) ? <ErrorCard err={st.err} onRetry={st.reload} /> : null}
        {!st.data && !st.err && <div className="mkt-muted" data-copy="state.loading">{copy('state.loading')}</div>}
        {st.data && list.length === 0 && <div className="mkt-muted mkt-sm" data-copy="history.none">{copy('history.none')}</div>}
        {list.map((x) => (
          <div key={x.epoch} className="mkt-statement" data-testid={`mkt-statement-${x.epoch}`} data-final={x.final}>
            <div className="mkt-cardhead">
              <span className="mkt-fork">
                <strong data-copy="history.epoch">{copy('history.epoch', { n: x.epoch })}</strong>
                {x.final ? <Badge tone="success" data-copy="history.final">{copy('history.final')}</Badge> : <Badge tone="pending" data-copy="history.open">{copy('history.open')}</Badge>}
              </span>
              <button type="button" className="ds-btn ds-ghost ds-sm" aria-expanded={open === x.epoch} data-testid={`mkt-statement-open-${x.epoch}`} data-copy={open === x.epoch ? 'start.hide' : 'history.lines'}
                onClick={() => setOpen(open === x.epoch ? null : x.epoch)}>{open === x.epoch ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}{copy(open === x.epoch ? 'start.hide' : 'history.lines')}</button>
            </div>
            <div className="mkt-sm" data-copy="history.paid">{copy('history.paid', { paid: fmtTrac(x.paid), value: fmtTrac(x.value), source: sourceName(x.source) })}</div>
            <div className="mkt-muted mkt-xs" data-copy={x.final ? 'history.line.final' : 'history.line.open'}>
              {copy(x.final ? 'history.line.final' : 'history.line.open', { counted: fmtTrac(x.counted), held: fmtTrac(x.held), unused: fmtTrac(x.unused), calls: x.calls.toLocaleString('en-US') })}
            </div>
            {open === x.epoch && (
              <div className="ds-table-scroll">
                <table className="data-table" data-testid={`mkt-statement-lines-${x.epoch}`}>
                  <thead><tr>
                    {(['history.col.service', 'history.col.seller', 'history.col.calls', 'history.col.counted', 'history.col.txs'] as const).map((k) => <th key={k} className={k === 'history.col.calls' || k === 'history.col.counted' ? 'ds-num' : undefined} data-copy={k}>{copy(k)}</th>)}
                  </tr></thead>
                  <tbody>
                    {x.lines.map((l) => (
                      <tr key={`${l.serviceId}-${l.seller}`}>
                        <td>{label(l.serviceId)}</td>
                        <td className="mkt-muted">{sellerName(l.seller)}</td>
                        <td className="ds-num">{l.calls.toLocaleString('en-US')}</td>
                        <td className="ds-num">{copy('ov.trac', { trac: fmtTrac(l.counted) })}</td>
                        <td className="mkt-mono mkt-muted">{l.txs.map(fmtHex).join(' ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))}
        <p className="mkt-muted mkt-xs" data-copy="history.note">{copy('history.note')}</p>
      </Card>
      <Reconciliation catalog={catalog} epoch={catalog.epoch} />
    </>
  );
}
