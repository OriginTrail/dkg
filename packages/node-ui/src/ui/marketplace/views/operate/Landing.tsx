// Operate › Landing: receipts earn only if they land in time. What waits to
// land and what it is worth, the two things landing depends on (a proof in the
// epoch and gas in the operational wallets), this epoch's receipts by the state
// each is in now, as the node's ledger counts them, the batches with their
// transactions, the landing settings in the node config's own terms, and what
// would be lost if the node shut down now.
import React, { useState } from 'react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy } from '../../copy.generated.js';
import { marketplaceApi } from '../../api/client.js';
import { pendingApi } from '../../api/pending-client.js';
import { receiptsOf, type LandingPage, type LandingSettings } from '../../api/pending-types.js';
import type { LandNowAnswer, LandingReport, LandingStop } from '../../api/types.js';
import type { CopyKey } from '../../copy.generated.js';
import { fmtAt, fmtHex, fmtTrac } from '../../amounts.js';
import { ErrorCard, relAt, useLoad } from '../../shared.js';
import { useMarketplaceNav } from '../../navigation.js';
import { rereadStatus } from '../../parts/status.js';
import { ItemRow, StepFlow } from '../../parts/Item.js';
import { ExternalMark } from '../../../components/ds/ExternalMark.js';

/** What a landing came to, in the fields the last landing's report and a Land now answer share. */
type Landed = { stopped: LandingStop } | { batches: ReadonlyArray<{ items: number }>; refused: number; waiting: boolean };

/** The last landing's report in those fields: its sent batches are the batches. */
const landedOf = (r: LandingReport): Landed => ('stopped' in r ? r : { batches: r.sent, refused: r.refused, waiting: r.waiting });

function landedLine(r: Landed): { key: CopyKey; vars: Record<string, string | number> } {
  if ('stopped' in r) return { key: `operate.stopped.${r.stopped}`, vars: {} };
  if (r.batches.length === 0) return { key: r.waiting ? 'operate.land.waiting' : 'operate.land.none', vars: { refused: r.refused } };
  return { key: 'operate.land.sent', vars: { n: r.batches.length, items: r.batches.reduce((s, b) => s + b.items, 0), refused: r.refused } };
}

/** A share of 1 as a whole percent, as the form shows it. */
const pctOfShare = (share: number) => String(Math.round(share * 100));

function SettingsForm({ settings, pending, epoch, onSaved }: { settings: LandingSettings; pending: boolean; epoch: number; onSaved: () => void }): React.ReactElement {
  const [every, setEvery] = useState(String(settings.landingIntervalMinutes));
  const [share, setShare] = useState(pctOfShare(settings.nearLimitShare));
  const [stop, setStop] = useState(String(settings.stopServingSeconds));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [saved, setSaved] = useState<'now' | 'restart' | null>(null);
  const n = (s: string, min: number, max = Infinity) => { const v = Number(s); return s.trim() !== '' && Number.isInteger(v) && v >= min && v <= max ? v : null; };
  const [e, p, st] = [n(every, 1), n(share, 0, 100), n(stop, 0)];
  const next: LandingSettings | null = e !== null && p !== null && st !== null ? { landingIntervalMinutes: e, nearLimitShare: p / 100, stopServingSeconds: st } : null;
  const changed = !!next && (next.landingIntervalMinutes !== settings.landingIntervalMinutes || pctOfShare(next.nearLimitShare) !== pctOfShare(settings.nearLimitShare) || next.stopServingSeconds !== settings.stopServingSeconds);
  const save = () => {
    if (!next || busy) return;
    setBusy(true); setErr(null); setSaved(null);
    pendingApi.saveLanding(next).then((l) => { setSaved(l.restartNeeded ? 'restart' : 'now'); rereadStatus(); onSaved(); }).catch(setErr).finally(() => setBusy(false));
  };
  const field = (value: string, set: (v: string) => void, label: string, testId: string) => (
    <input className="ds-input mkt-input mkt-input--short mkt-mono" inputMode="numeric" value={value} aria-label={label} aria-invalid={value !== '' && Number.isNaN(Number(value))} data-testid={testId} onChange={(e) => set(e.target.value)} />
  );
  return (
    <div className="ds-card mkt-card" data-testid="mkt-landing-settings">
      <h2 data-copy="landing.settings">{copy('landing.settings')}</h2>
      <div className="mkt-field"><span data-copy="landing.batch">{copy('landing.batch')}</span>
        <span className="mkt-fork mkt-sm">{copy('landing.every')} {field(every, setEvery, copy('landing.every.label'), 'mkt-landing-every')} {copy('landing.every.rest')}</span></div>
      <div className="mkt-field"><span data-copy="landing.sooner">{copy('landing.sooner')}</span>
        <span className="mkt-fork mkt-sm">{copy('landing.share')} {field(share, setShare, copy('landing.share.label'), 'mkt-landing-share')} {copy('landing.share.rest')}</span></div>
      <div className="mkt-field"><span data-copy="landing.stop">{copy('landing.stop')}</span>
        <span className="mkt-fork mkt-sm">{field(stop, setStop, copy('landing.stop.label'), 'mkt-landing-stop')} {copy('landing.stop.rest')}</span></div>
      {!next && <div className="mkt-errline mkt-xs" data-copy="landing.invalid">{copy('landing.invalid')}</div>}
      {saved && <div className="mkt-yours" role="status" data-testid="mkt-landing-saved" data-copy={saved === 'restart' ? 'settings.saved.restart' : 'settings.saved'}>{copy(saved === 'restart' ? 'settings.saved.restart' : 'settings.saved', { n: epoch })}</div>}
      {!saved && pending && <div className="mkt-muted mkt-xs" data-testid="mkt-landing-pending" data-copy="landing.pending">{copy('landing.pending')}</div>}
      {err ? <ErrorCard err={err} onRetry={save} /> : null}
      <div className="mkt-fork mkt-gate-actions">
        <button type="button" className="ds-btn" data-testid="mkt-landing-save" data-copy="landing.save" disabled={!changed || busy} onClick={save}>{busy ? copy('state.working') : copy('landing.save')}</button>
      </div>
    </div>
  );
}

export function LandingPanel(): React.ReactElement {
  const l = useLoad(() => pendingApi.landing());
  const go = useMarketplaceNav();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [landed, setLanded] = useState<LandNowAnswer | null>(null);
  if (l.err && !l.data) return <div className="ds-card mkt-card"><ErrorCard err={l.err} onRetry={l.reload} /></div>;
  if (!l.data) return <div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div>;
  const d: LandingPage = l.data;
  const land = () => {
    if (busy) return;
    setBusy(true); setErr(null);
    marketplaceApi.landNow()
      .then((r) => { setLanded(r); l.reload(); })
      .catch(setErr).finally(() => setBusy(false));
  };
  const t = d.thisEpoch;
  const report: Landed | null = landed ?? (d.lastLanding ? landedOf(d.lastLanding) : null);
  const line = report ? landedLine(report) : null;
  const tx = (hash: string) => d.explorer
    ? <a className="mkt-mono mkt-txlink" href={`${d.explorer}/tx/${hash}`} target="_blank" rel="noreferrer" title={hash}>{fmtHex(hash)}<ExternalMark /></a>
    : <span className="mkt-mono" title={hash}>{fmtHex(hash)}</span>;
  return (
    <>
      <div className="ds-card mkt-card" data-testid="mkt-landing-waiting" data-waiting={d.waiting.receipts}>
        <div className="mkt-cardhead">
          <h2 data-copy={d.waiting.receipts > 0 ? 'landing.title' : 'landing.title.none'}>{copy(d.waiting.receipts > 0 ? 'landing.title' : 'landing.title.none', { n: d.waiting.receipts })}</h2>
          <span className="mkt-sec mkt-sm" data-copy="landing.ends">{copy('landing.ends', { n: d.epoch, t: relAt(d.endsAt) })}</span>
        </div>
        <p className="mkt-muted mkt-xs" data-copy="landing.intro">{copy('landing.intro')}</p>
        <div className="mkt-cardhead">
          <span className="mkt-sm" data-copy="landing.value">{copy('landing.value', { trac: fmtTrac(d.waiting.value), t: relAt(d.nextLandingAt) })}</span>
          <button type="button" className="ds-btn ds-primary" data-testid="mkt-landing-land" data-copy="operate.land.cta" disabled={busy || d.waiting.receipts === 0} onClick={land}>{busy ? copy('state.working') : copy('operate.land.cta')}</button>
        </div>
        {line && <div className="mkt-muted mkt-xs" role="status" data-testid="mkt-land-result" data-copy={line.key}>{copy(line.key, line.vars)}</div>}
        {err ? <ErrorCard err={err} onRetry={land} /> : null}
        <ItemRow tone={d.proved ? 'success' : 'warning'} testId="mkt-landing-proof" state={d.proved ? 'done' : 'open'}
          title={<span data-copy={d.proved ? 'start.proved' : 'start.proof'}>{copy(d.proved ? 'start.proved' : 'start.proof', { n: d.epoch })}</span>}>
          <span className="mkt-muted mkt-xs" data-copy="landing.proof.body">{copy('landing.proof.body')}</span>
        </ItemRow>
        <ItemRow tone={BigInt(d.gas.eth) > 0n ? 'success' : 'danger'} testId="mkt-landing-gas"
          title={<span data-copy="landing.gas">{copy('landing.gas', { eth: d.gas.ethEther, n: d.gas.wallets })}</span>}
          actions={<button type="button" className="ds-btn" data-testid="mkt-landing-wallets" data-copy="op.wallets" onClick={() => go('operate', 'wallets')}>{copy('op.wallets')}</button>}>
          <span className="mkt-muted mkt-xs" data-copy="landing.gas.body">{copy('landing.gas.body', { n: d.gas.batches })}</span>
        </ItemRow>
      </div>

      <div className="ds-card mkt-card" data-testid="mkt-landing-epoch">
        <h2 data-copy="operate.epoch.title">{copy('operate.epoch.title')}</h2>
        <StepFlow testId="mkt-landing-flow" steps={[
          { key: 'landing.served', value: t.receipts.served.toLocaleString('en-US'), sub: copy('landing.served.sub') },
          { key: 'landing.sent', value: t.receipts.sent.toLocaleString('en-US'), sub: copy('landing.sent.sub') },
          { key: 'landing.landed', value: t.receipts.landed.toLocaleString('en-US'), sub: copy('landing.landed.sub', { trac: fmtTrac(t.landed.value), n: t.landed.batches }) },
          { key: 'landing.counted', value: copy('ov.trac', { trac: fmtTrac(t.counted.value) }), sub: copy('earn.counted.sub') },
          { key: 'landing.notcounted', value: String(t.receipts.refused + t.receipts.missed), sub: copy('landing.notcounted.sub', { refused: t.receipts.refused, missed: t.receipts.missed }) },
        ]} />
        <p className="mkt-muted mkt-xs" data-copy="landing.states.note">{copy('landing.states.note', { n: receiptsOf(t.receipts).toLocaleString('en-US') })}</p>
        <p className="mkt-muted mkt-xs" data-copy="landing.counted.note">{copy('landing.counted.note')}</p>
      </div>

      <div className="ds-card mkt-card" data-testid="mkt-landing-batches">
        <h2 data-copy="landing.batches">{copy('landing.batches')}</h2>
        {d.batches.length === 0 ? <div className="mkt-muted mkt-sm" data-copy="operate.batches.none">{copy('operate.batches.none')}</div> : (
          <div className="ds-table-scroll">
            <table className="data-table ds-table-pin">
              <thead><tr>
                {(['landing.col.tx', 'landing.col.at', 'landing.col.receipts', 'landing.col.value', 'landing.col.counted', 'landing.col.gas'] as const).map((k) => <th key={k} className={k === 'landing.col.tx' || k === 'landing.col.at' ? undefined : 'ds-num'} data-copy={k}>{copy(k)}</th>)}
              </tr></thead>
              <tbody>
                {d.batches.map((b) => (
                  <tr key={b.tx} data-reverted={b.reverted}>
                    <td>{tx(b.tx)}{b.reverted && <> <Badge tone="danger" data-copy="landing.reverted">{copy('landing.reverted')}</Badge></>}</td>
                    <td className="mkt-muted">{fmtAt(b.at)}</td>
                    <td className="ds-num">{b.items.toLocaleString('en-US')}</td>
                    <td className="ds-num">{copy('ov.trac', { trac: fmtTrac(b.value) })}</td>
                    <td className="ds-num">{copy('ov.trac', { trac: fmtTrac(b.counted) })}</td>
                    <td className="ds-num">{b.gasUsed.toLocaleString('en-US')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {d.batches.some((b) => b.reverted) && <p className="mkt-muted mkt-xs" data-copy="landing.reverted.note">{copy('landing.reverted.note')}</p>}
      </div>

      {/* The form starts from what is saved to the node config, which applies when the node restarts. */}
      <SettingsForm settings={d.pendingSettings ?? d.settings} pending={!!d.pendingSettings} epoch={d.epoch} onSaved={l.reload} />

      {d.waiting.receipts > 0 && (
        <div className="mkt-notice" role="note" data-testid="mkt-landing-shutdown">
          <span><strong data-copy="landing.shutdown">{copy('landing.shutdown')}</strong>{' '}<span data-copy="landing.shutdown.body">{copy('landing.shutdown.body', { n: d.waiting.receipts, trac: fmtTrac(d.waiting.value), epoch: d.epoch })}</span></span>
          <button type="button" className="ds-btn ds-sm" data-testid="mkt-landing-land-first" data-copy="landing.shutdown.cta" disabled={busy} onClick={land}>{copy('landing.shutdown.cta')}</button>
        </div>
      )}
    </>
  );
}
