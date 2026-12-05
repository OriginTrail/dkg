// Earnings (seller): what this node served this epoch and how much of it is
// on chain, with one line on sending receipts and "Send now"; the reward,
// which buyers pay to the network and the network shares by what each seller
// put on chain and its stake, with this node's numbers kept apart from the
// network's; the calls it served, where the node lists them
// (OriginTrail/dkg#4034); ended epochs; and, behind a disclosure, the
// transactions that carried its receipts.
import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Badge } from '../../components/ds/Badge.js';
import { StatStrip } from '../../components/ContextGraphPrimitives.js';
import { copy, type CopyKey } from '../copy.generated.js';
import { isMarketplaceAbsent, isMarketplaceOff, marketplaceApi } from '../api/client.js';
import type { LandNowAnswer, LandingReport, LandingStop, SellerActivityAnswer, SellerStatus, ServedCallRow } from '../api/types.js';
import { fmtAt, fmtCount, fmtHex, fmtTime, fmtTrac, modelName, sumWei } from '../amounts.js';
import { ErrorCard, MarketplacePage, OffCard, relAt, useLoad } from '../shared.js';

/** What a landing came to, in the fields the last landing's report and a Send now answer share. */
type Landed = { stopped: LandingStop } | { batches: ReadonlyArray<{ items: number }>; refused: number; waiting: boolean };

/** The last landing's report in those fields: its sent batches are the batches. */
const landedOf = (r: LandingReport): Landed => ('stopped' in r ? r : { batches: r.sent, refused: r.refused, waiting: r.waiting });

function landedLine(r: Landed): { key: CopyKey; vars: Record<string, string | number> } {
  if ('stopped' in r) return { key: `operate.stopped.${r.stopped}`, vars: {} };
  if (r.batches.length === 0) return { key: r.waiting ? 'operate.land.waiting' : 'operate.land.none', vars: { refused: r.refused } };
  return { key: r.batches.length === 1 ? 'operate.land.sent.one' : 'operate.land.sent', vars: { n: r.batches.length, items: r.batches.reduce((s, b) => s + b.items, 0), refused: r.refused } };
}

/** This epoch on this node: served, on chain and waiting, how receipts are sent, and what does not count. */
function Served({ s, onSent }: { s: SellerStatus; onSent: () => void }): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const [landed, setLanded] = useState<LandNowAnswer | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const l = s.ledger;
  const waitingCount = l.served + l.sent;
  const servedValue = sumWei([l.heldValue, l.landedValue]);
  const notCounted = BigInt(l.landedValue) - BigInt(l.counted);
  const report: Landed | null = landed ?? (s.lastLanding ? landedOf(s.lastLanding) : null);
  const line = report ? landedLine(report) : null;
  const sendNow = () => {
    if (busy) return;
    setBusy(true); setErr(null);
    marketplaceApi.landNow().then((r) => { setLanded(r); onSent(); }).catch(setErr).finally(() => setBusy(false));
  };
  return (
    <div className="ds-card mkt-card" data-testid="mkt-ledger">
      <div className="mkt-planhead">
        <h2 data-copy="earn.served.title">{copy('earn.served.title', { n: s.epoch })}</h2>
        <Badge tone="muted" data-copy="earn.this.node">{copy('earn.this.node')}</Badge>
      </div>
      <StatStrip items={[
        { id: 'served', label: copy('earn.served'), value: copy('earn.trac', { trac: fmtTrac(servedValue) }), hint: copy('earn.served.hint', { n: fmtCount(waitingCount + l.landed + l.refused + l.missed) }) },
        { id: 'onchain', label: copy('earn.onchain'), value: copy('earn.trac', { trac: fmtTrac(l.landedValue) }), hint: copy('earn.receipts', { n: fmtCount(l.landed) }) },
        { id: 'waiting', label: copy('earn.waiting'), value: copy('earn.trac', { trac: fmtTrac(l.heldValue) }), hint: copy('earn.receipts', { n: fmtCount(waitingCount) }) },
      ]} />
      <div className="mkt-mhead" data-testid="mkt-ledger-counts">
        <span className="mkt-sec mkt-sm" data-copy="earn.sending">{copy('earn.sending', { t: relAt(s.nextLandingAt) })}</span>
        <button type="button" className="ds-btn" data-testid="mkt-land-now" data-copy="earn.send.cta" onClick={sendNow} disabled={busy}>{busy ? copy('state.working') : copy('earn.send.cta')}</button>
      </div>
      {line && <div className="mkt-muted mkt-xs" data-testid="mkt-land-result" data-copy={line.key}>{copy(line.key, line.vars)}</div>}
      {err ? <ErrorCard err={err} onRetry={sendNow} /> : null}
      {notCounted > 0n && <div className="mkt-xs mkt-sec" data-testid="mkt-not-counted" data-copy="earn.notcounted">{copy('earn.notcounted', { trac: fmtTrac(notCounted.toString()) })}</div>}
      {l.refused > 0 && <div className="mkt-xs mkt-errline" data-copy="earn.refused">{copy('earn.refused', { n: fmtCount(l.refused) })}</div>}
      {l.missed > 0 && <div className="mkt-xs mkt-errline" data-copy="earn.missed">{copy('earn.missed', { n: fmtCount(l.missed) })}</div>}
    </div>
  );
}

/** The reward: the network's total and this node's share, kept apart; an estimate until the epoch ends. */
function Reward({ s }: { s: SellerStatus }): React.ReactElement {
  const t = s.thisEpoch;
  const gross = t.grossSoFar;
  return (
    <div className="ds-card mkt-card" data-testid="mkt-reward">
      <div className="mkt-planhead">
        <h2 data-copy="earn.reward.title">{copy('earn.reward.title')}</h2>
        <Badge tone="muted" data-copy="earn.network">{copy('earn.network')}</Badge>
      </div>
      <StatStrip items={[
        { id: 'pool', label: copy('earn.pool'), value: copy('earn.trac', { trac: fmtTrac(t.poolSoFar) }), hint: copy('earn.pool.hint', { n: s.epoch }) },
        { id: 'node', label: copy('earn.node.onchain'), value: copy('earn.trac', { trac: fmtTrac(t.servedValue) }), hint: copy('earn.node.weighted', { trac: fmtTrac(t.weightedValue) }) },
        { id: 'reward', label: copy('earn.reward'), value: gross !== undefined ? copy('earn.trac.about', { trac: fmtTrac(gross) }) : '—',
          hint: gross !== undefined ? copy('earn.reward.hint', { t: relAt(s.endsAt) }) : copy('earn.reward.none') },
      ]} />
      <p className="mkt-muted mkt-xs" data-copy="earn.reward.note">{copy('earn.reward.note')}</p>
      <p className="mkt-muted mkt-xs" data-copy="earn.reward.share">{copy('earn.reward.share')}</p>
    </div>
  );
}

const CALL_STATE: Record<ServedCallRow['state'], { key: CopyKey; tone: 'success' | 'pending' | 'danger' }> = {
  served: { key: 'earn.call.waiting', tone: 'pending' },
  sent: { key: 'earn.call.sent', tone: 'pending' },
  landed: { key: 'earn.call.onchain', tone: 'success' },
  refused: { key: 'earn.call.refused', tone: 'danger' },
  missed: { key: 'earn.call.missed', tone: 'danger' },
};

/** The calls this node served, where the node lists them. A node without the route says nothing more than that. */
function Calls({ label }: { label: (serviceId: string) => string }): React.ReactElement {
  const a = useLoad<SellerActivityAnswer>(() => marketplaceApi.sellerActivity());
  const absent = isMarketplaceAbsent(a.err);
  const calls = a.data?.calls ?? [];
  return (
    <div className="ds-card mkt-card" data-testid="mkt-served-calls">
      <h2 data-copy="earn.calls.title">{copy('earn.calls.title')}</h2>
      {absent && <div className="mkt-muted mkt-xs" data-testid="mkt-served-calls-absent" data-copy="earn.calls.absent">{copy('earn.calls.absent')}</div>}
      {a.err && !absent && !a.data ? <ErrorCard err={a.err} onRetry={a.reload} /> : null}
      {a.data && calls.length === 0 && <div className="mkt-muted mkt-xs" data-copy="earn.calls.none">{copy('earn.calls.none')}</div>}
      {calls.length > 0 && (
        <div className="ds-table-scroll">
          <table className="mkt-act" data-testid="mkt-served-calls-rows">
            <thead>
              <tr>
                {(['earn.col.time', 'earn.col.service', 'earn.col.buyer', 'earn.col.units', 'earn.col.value', 'earn.col.receipt'] as const).map((k) => (
                  <th key={k} className="ds-table-head" data-copy={k}>{copy(k)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {calls.map((c) => {
                const st = CALL_STATE[c.state] ?? CALL_STATE.served;
                return (
                  <tr key={c.callId} data-state={c.state}>
                    <td className="mkt-mono" data-copy="_data">{fmtTime(c.at)}</td>
                    <td data-copy="_data">{label(c.serviceId)}</td>
                    <td className="mkt-mono mkt-muted" data-copy="_data" title={c.buyer ?? undefined}>{c.buyer ? fmtHex(c.buyer) : '—'}</td>
                    <td data-copy="_data">{fmtCount(c.units)}</td>
                    <td data-copy="earn.trac">{copy('earn.trac', { trac: fmtTrac(c.value) })}</td>
                    <td data-copy={st.key}>
                      <Badge tone={st.tone} size="sm">{copy(st.key)}</Badge>
                      {c.tx && <span className="mkt-mono mkt-muted" data-copy="_data"> {fmtHex(c.tx)}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="mkt-muted mkt-xs" data-copy="earn.calls.note">{copy('earn.calls.note')}</div>
    </div>
  );
}

function Ended({ s }: { s: SellerStatus }): React.ReactElement {
  const [showTx, setShowTx] = useState(false);
  return (
    <div className="ds-card mkt-card" data-testid="mkt-batches">
      <h2 data-copy="operate.ended">{copy('operate.ended')}</h2>
      {s.ended.length === 0 && <div className="mkt-muted mkt-xs" data-copy="operate.ended.none">{copy('operate.ended.none')}</div>}
      {s.ended.length > 0 && (
        <div className="ds-table-scroll">
          <table className="mkt-act" data-testid="mkt-ended">
            <thead>
              <tr>{(['earn.col.epoch', 'earn.col.pool', 'earn.col.reward'] as const).map((k) => <th key={k} className="ds-table-head" data-copy={k}>{copy(k)}</th>)}</tr>
            </thead>
            <tbody>
              {s.ended.map((e) => (
                <tr key={e.epoch}>
                  <td className="mkt-mono" data-copy="earn.epoch">{copy('earn.epoch', { n: e.epoch })}</td>
                  <td data-copy="earn.trac">{copy('earn.trac', { trac: fmtTrac(e.pool) })}</td>
                  <td data-copy="earn.trac">{copy('earn.trac', { trac: fmtTrac(e.gross) })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <button type="button" className="ds-btn ds-ghost ds-sm" aria-expanded={showTx} data-testid="mkt-batches-toggle" data-copy="operate.batches" onClick={() => setShowTx((o) => !o)}>
        {showTx ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}{copy('operate.batches')}
      </button>
      {showTx && s.batches.length === 0 && <div className="mkt-muted mkt-xs" data-copy="operate.batches.none">{copy('operate.batches.none')}</div>}
      {showTx && s.batches.length > 0 && (
        <div className="ds-table-scroll">
          <table className="mkt-act">
            <tbody>
              {s.batches.slice(0, 10).map((b) => (
                <tr key={b.tx}>
                  <td className="mkt-mono" data-copy="_data">{fmtHex(b.tx)}</td>
                  <td className="mkt-muted" data-copy="_data">{fmtAt(b.at)}</td>
                  <td data-copy="operate.batch.items">{copy('operate.batch.items', { n: b.items })}</td>
                  <td data-copy="operate.batch.value">{copy('operate.batch.value', { value: fmtTrac(b.value), counted: fmtTrac(b.counted) })}</td>
                  <td className="mkt-muted" data-copy="operate.batch.gas">{copy('operate.batch.gas', { n: fmtCount(b.gasUsed) })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function EarningsView(): React.ReactElement {
  const st = useLoad(() => marketplaceApi.sellerStatus());
  const cat = useLoad(() => marketplaceApi.catalog());
  const label = (id: string) => modelName(cat.data?.services.find((s) => s.serviceId === id)?.label ?? fmtHex(id));

  if (isMarketplaceOff(st.err)) {
    return <MarketplacePage page="earnings" state="inactive"><OffCard selling testId="mkt-operate-inactive" /></MarketplacePage>;
  }
  if (isMarketplaceAbsent(st.err)) return <MarketplacePage page="earnings" state="absent"><OffCard absent /></MarketplacePage>;
  if (st.err && !st.data) {
    return (
      <MarketplacePage page="earnings" state="error">
        <div className="ds-card mkt-card"><div data-copy="operate.error">{copy('operate.error')}</div><ErrorCard err={st.err} onRetry={st.reload} /></div>
      </MarketplacePage>
    );
  }
  if (!st.data) return <MarketplacePage page="earnings" state="loading"><div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div></MarketplacePage>;
  const s = st.data;
  return (
    <MarketplacePage page="earnings" state="active" epoch={s.epoch}>
      {st.err ? <ErrorCard err={st.err} onRetry={st.reload} /> : null}
      <Served s={s} onSent={st.reload} />
      <Reward s={s} />
      <Calls label={label} />
      <Ended s={s} />
    </MarketplacePage>
  );
}
