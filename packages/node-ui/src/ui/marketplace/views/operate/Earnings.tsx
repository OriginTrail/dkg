// Operate › Earnings: how this node is paid. Buyers pay the network's pool,
// not this node; when the epoch ends the pool is shared between the nodes that
// sold, as the chain computes it: by what each landed and counted, and by
// that value at each node's stake factor, blended by the epoch's λ. Five steps
// from served to reward, the share as its two parts and their blend, the
// proof without which the chain pays nothing, who receives the reward, the
// ended epochs, and what selling cost this epoch.
import React, { useState } from 'react';
import { copy } from '../../copy.generated.js';
import { marketplaceApi } from '../../api/client.js';
import { pendingApi } from '../../api/pending-client.js';
import type { Earnings } from '../../api/pending-types.js';
import { fmtTrac } from '../../amounts.js';
import { ErrorCard, relAt, useLoad } from '../../shared.js';
import { Facts, ShareBar, StepFlow } from '../../parts/Item.js';
import { csvOf, downloadCsv } from '../../parts/exportCsv.js';
import { ExternalMark } from '../../../components/ds/ExternalMark.js';

const pct = (bps: number) => (bps / 100).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function LandNotice({ receipts, value, onLanded }: { receipts: number; value: string; onLanded: () => void }): React.ReactElement | null {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  if (receipts <= 0) return null;
  const land = () => {
    if (busy) return;
    setBusy(true); setErr(null);
    marketplaceApi.landNow().then(onLanded).catch(setErr).finally(() => setBusy(false));
  };
  return (
    <div className="mkt-notice" role="note" data-testid="mkt-earn-waiting">
      <span data-copy="earn.waiting">{copy('earn.waiting', { n: receipts, trac: fmtTrac(value) })}</span>
      <button type="button" className="ds-btn ds-sm" data-testid="mkt-earn-land" data-copy="operate.land.cta" disabled={busy} onClick={land}>{busy ? copy('state.working') : copy('operate.land.cta')}</button>
      {err ? <ErrorCard err={err} /> : null}
    </div>
  );
}

export function EarningsPanel({ stakingUrl }: { stakingUrl: string | null }): React.ReactElement {
  const e = useLoad(() => pendingApi.earnings());
  if (e.err && !e.data) return <div className="ds-card mkt-card"><ErrorCard err={e.err} onRetry={e.reload} /></div>;
  if (!e.data) return <div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div>;
  const d: Earnings = e.data;
  const exportEnded = () => downloadCsv(`earnings-epochs-${d.ended.at(-1)?.epoch ?? ''}-${d.ended[0]?.epoch ?? ''}.csv`, csvOf(
    ['epoch', 'pool_trac', 'landed_trac', 'share_pct', 'reward_trac', 'operator_fee_trac', 'landing_gas_eth'],
    d.ended.map((x) => [x.epoch, x.poolTrac, x.landedTrac, pct(x.shareBps), x.rewardTrac, x.operatorFeeTrac, x.gasEther]),
  ));
  return (
    <>
      <div className="ds-card mkt-card" data-testid="mkt-earn-steps">
        <div className="mkt-cardhead">
          <h2 data-copy="earn.title">{copy('earn.title', { n: d.epoch })}</h2>
          <span className="mkt-sec mkt-sm" data-copy="earn.estimate">{copy('earn.estimate', { t: relAt(d.endsAt) })}</span>
        </div>
        <p className="mkt-muted mkt-xs" data-copy="earn.intro">{copy('earn.intro')}</p>
        <StepFlow testId="mkt-earn-flow" steps={[
          { key: 'earn.served', value: copy('ov.trac', { trac: fmtTrac(d.served.value) }), sub: copy('earn.served.sub', { n: d.served.calls.toLocaleString('en-US') }) },
          { key: 'earn.landed', value: copy('ov.trac', { trac: fmtTrac(d.landed.value) }), sub: copy('earn.landed.sub', { n: d.landed.receipts.toLocaleString('en-US') }) },
          { key: 'earn.counted', value: copy('ov.trac', { trac: fmtTrac(d.counted.value) }), sub: copy('earn.counted.sub') },
          { key: 'earn.share', value: copy('earn.pct', { pct: pct(d.share.blendedBps) }), sub: copy('earn.share.sub', { pool: fmtTrac(d.pool.value) }) },
          { key: 'earn.reward', value: copy('ov.trac.about', { trac: fmtTrac(d.reward.value) }), sub: copy('earn.reward.sub'), tone: 'strong' },
        ]} />
        {!d.proved && <div className="mkt-notice" role="note" data-testid="mkt-earn-noproof" data-copy="earn.noproof">{copy('earn.noproof', { n: d.epoch })}</div>}
        <LandNotice receipts={d.waiting.receipts} value={d.waiting.value} onLanded={e.reload} />
      </div>

      <div className="ds-card mkt-card" data-testid="mkt-earn-share">
        <h2 data-copy="earn.share.title">{copy('earn.share.title')}</h2>
        <div className="mkt-sharerow">
          <span data-copy="earn.byvalue">{copy('earn.byvalue')}</span><span className="mkt-mono">{copy('earn.pct', { pct: pct(d.share.byValueBps) })}</span>
          <span className="mkt-sharecol"><ShareBar pct={d.share.byValueBps / 10} label={copy('earn.pct', { pct: pct(d.share.byValueBps) })} />
            <span className="mkt-muted mkt-xs" data-copy="earn.byvalue.sub">{copy('earn.byvalue.sub', { counted: fmtTrac(d.share.counted), network: fmtTrac(d.share.networkCounted) })}</span></span>
        </div>
        <div className="mkt-sharerow">
          <span data-copy="earn.byweighted">{copy('earn.byweighted')}</span><span className="mkt-mono">{copy('earn.pct', { pct: pct(d.share.byWeightedBps) })}</span>
          <span className="mkt-sharecol"><ShareBar pct={d.share.byWeightedBps / 10} label={copy('earn.pct', { pct: pct(d.share.byWeightedBps) })} />
            <span className="mkt-muted mkt-xs" data-copy="earn.byweighted.sub">{copy('earn.byweighted.sub', { weighted: fmtTrac(d.share.weighted), network: fmtTrac(d.share.networkWeighted) })}</span></span>
        </div>
        <div className="mkt-sharerow">
          <strong data-copy="earn.used">{copy('earn.used')}</strong><span className="mkt-mono">{copy('earn.pct', { pct: pct(d.share.blendedBps) })}</span>
          <span className="mkt-muted mkt-xs" data-copy="earn.used.sub">{copy('earn.used.sub', { lambda: (d.share.lambdaBps / 10_000).toLocaleString('en-US', { maximumFractionDigits: 4 }), value: pct(10_000 - d.share.lambdaBps), weighted: pct(d.share.lambdaBps) })}</span>
        </div>
        <p className="mkt-muted mkt-xs" data-copy="earn.share.note">{copy('earn.share.note')}</p>
      </div>

      <div className="ds-card mkt-card" data-testid="mkt-earn-split">
        <div className="mkt-cardhead">
          <h2 data-copy="earn.split">{copy('earn.split')}</h2>
          {stakingUrl && <a className="ds-btn" href={stakingUrl} target="_blank" rel="noreferrer" data-copy="start.staking">{copy('start.staking')}<ExternalMark /></a>}
        </div>
        <Facts rows={[
          { key: 'earn.fee', value: copy('earn.fee.value', { pct: pct(d.operatorFeeBps), trac: fmtTrac(d.operator.value) }) },
          { key: 'earn.delegators', value: copy('earn.delegators.value', { pct: pct(10_000 - d.operatorFeeBps), trac: fmtTrac(d.delegators.value) }) },
        ]} />
        <p className="mkt-muted mkt-xs" data-copy="earn.split.note">{copy('earn.split.note')}</p>
      </div>

      <div className="ds-card mkt-card" data-testid="mkt-earn-ended">
        <div className="mkt-cardhead">
          <h2 data-copy="operate.ended">{copy('operate.ended')}</h2>
          {d.ended.length > 0 && <button type="button" className="ds-btn" data-testid="mkt-earn-export" data-copy="ctl.export" onClick={exportEnded}>{copy('ctl.export')}</button>}
        </div>
        {d.ended.length === 0 ? <div className="mkt-muted mkt-sm" data-copy="operate.ended.none">{copy('operate.ended.none')}</div> : (
          <div className="ds-table-scroll">
            <table className="data-table ds-table-pin">
              <thead><tr>
                {(['earn.col.epoch', 'earn.col.pool', 'earn.col.landed', 'earn.col.share', 'earn.col.reward', 'earn.col.fee', 'earn.col.gas'] as const).map((k) => <th key={k} className={k === 'earn.col.epoch' ? undefined : 'ds-num'} data-copy={k}>{copy(k)}</th>)}
              </tr></thead>
              <tbody>
                {d.ended.map((x) => (
                  <tr key={x.epoch}>
                    <td className="mkt-mono">{x.epoch}</td>
                    <td className="ds-num">{copy('ov.trac', { trac: fmtTrac(x.pool) })}</td>
                    <td className="ds-num">{copy('ov.trac', { trac: fmtTrac(x.landed) })}</td>
                    <td className="ds-num">{copy('earn.pct', { pct: pct(x.shareBps) })}</td>
                    <td className="ds-num">{copy('ov.trac', { trac: fmtTrac(x.reward) })}</td>
                    <td className="ds-num">{copy('ov.trac', { trac: fmtTrac(x.operatorFee) })}</td>
                    <td className="ds-num">{copy('earn.eth', { eth: x.gasEther })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="ds-card mkt-card" data-testid="mkt-earn-costs">
        <h2 data-copy="earn.costs">{copy('earn.costs')}</h2>
        <Facts rows={[
          { key: 'earn.costs.landing', value: copy('earn.costs.landing.value', { n: d.costs.landing.batches, eth: d.costs.landing.gasEther }) },
          { key: 'earn.costs.offers', value: copy('earn.costs.offers.value', { n: d.costs.offers.extended, trac: fmtTrac(d.costs.offers.trac) }) },
        ]} />
      </div>
    </>
  );
}
