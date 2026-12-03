// The node's marketplace settings, as Overview shows them and writes them
// (`PUT /settings`): buying, selling, and the reference rate for USD figures.
// What turning something off stops is said before Save. The node reads them
// from its config when it starts, so a save says when it applies: the
// answer's restartNeeded, until the node restarts, keeps the saved values.
import React, { useState } from 'react';
import { copy } from '../../copy.generated.js';
import { pendingApi } from '../../api/pending-client.js';
import type { MarketplaceStatus } from '../../api/pending-types.js';
import { fmtAt, fmtHex } from '../../amounts.js';
import { ErrorCard } from '../../shared.js';
import { Facts } from '../../parts/Item.js';

export function NodeSettings({ status, onSaved }: { status: MarketplaceStatus; onSaved: () => void }): React.ReactElement {
  const [open, setOpen] = useState(false);
  // A form starts from what is saved to the node config, which may not apply yet.
  const kept = status.pendingSettings ?? {};
  const [buying, setBuying] = useState(kept.buying ?? status.buying);
  const [selling, setSelling] = useState(kept.selling ?? status.selling);
  const keptRate = kept.tracUsd !== undefined ? kept.tracUsd : status.fx.tracUsd;
  const [rate, setRate] = useState(keptRate == null ? '' : String(keptRate));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [saved, setSaved] = useState<'now' | 'restart' | null>(null);
  const edge = status.role === 'edge';
  const rateNum = rate.trim() === '' ? null : Number(rate);
  const rateOk = rateNum === null || (Number.isFinite(rateNum) && rateNum > 0);
  const stops = [!buying && status.buying ? 'settings.off.buying' : null, !selling && status.selling ? 'settings.off.selling' : null].filter((k): k is 'settings.off.buying' | 'settings.off.selling' => k !== null);
  const save = () => {
    if (!rateOk || busy) return;
    setBusy(true); setErr(null); setSaved(null);
    pendingApi.saveSettings({ buying, selling: edge ? false : selling, tracUsd: rateNum })
      .then((s) => { setSaved(s.restartNeeded ? 'restart' : 'now'); setOpen(false); onSaved(); })
      .catch(setErr).finally(() => setBusy(false));
  };
  const fx = status.fx;
  return (
    <div className="ds-card mkt-card" data-testid="mkt-ov-node">
      <div className="mkt-cardhead">
        <h2 data-copy="ov.node">{copy('ov.node')}</h2>
        <button type="button" className="ds-btn" data-testid="mkt-ov-settings" data-copy="ov.settings" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{copy('ov.settings')}</button>
      </div>
      <Facts testId="mkt-ov-node-facts" rows={[
        { key: 'ov.node.buying', value: status.buying ? copy('ov.node.buying.on', { wallet: fmtHex(status.buyerWallet) }) : copy('ov.node.off') },
        { key: 'ov.node.selling', value: edge ? copy('ov.node.selling.edge') : status.selling ? copy('ov.node.selling.on', { id: status.identityId ?? '—' }) : copy('ov.node.off') },
        { key: 'ov.node.network', value: status.graph ? copy(status.graph.admitted ? 'ov.node.network.admitted' : 'ov.node.network.waiting', { chain: status.chain.name, graph: status.graph.id }) : status.chain.name },
        { key: 'ov.node.usd', value: fx.tracUsd == null ? copy('ov.node.usd.none') : copy('ov.node.usd.value', { usd: fx.tracUsd, at: fmtAt(fx.asOf) }) },
      ]} />
      {saved && <div className="mkt-yours" role="status" data-testid="mkt-ov-settings-saved" data-copy={saved === 'restart' ? 'settings.saved.restart' : 'settings.saved'}>{copy(saved === 'restart' ? 'settings.saved.restart' : 'settings.saved', { n: status.epoch })}</div>}
      {open && (
        <div className="ds-card-nested mkt-form" data-testid="mkt-ov-settings-form">
          <label className="mkt-check"><input type="checkbox" checked={buying} data-testid="mkt-settings-buying" onChange={(e) => setBuying(e.target.checked)} />{' '}<span data-copy="settings.buying">{copy('settings.buying')}</span></label>
          <label className="mkt-check"><input type="checkbox" checked={!edge && selling} disabled={edge} data-testid="mkt-settings-selling" onChange={(e) => setSelling(e.target.checked)} />{' '}<span data-copy="settings.selling">{copy('settings.selling')}</span></label>
          {edge && <div className="mkt-muted mkt-xs" data-copy="settings.selling.edge">{copy('settings.selling.edge')}</div>}
          <label className="mkt-field"><span data-copy="settings.rate">{copy('settings.rate')}</span>
            <span><input className="ds-input mkt-input mkt-input--short mkt-mono" inputMode="decimal" value={rate} data-testid="mkt-settings-rate" aria-invalid={!rateOk} onChange={(e) => setRate(e.target.value)} />{' '}<span className="mkt-muted mkt-xs" data-copy="settings.rate.unit">{copy('settings.rate.unit')}</span></span>
          </label>
          {!rateOk && <div className="mkt-errline mkt-xs" data-copy="settings.rate.invalid">{copy('settings.rate.invalid')}</div>}
          {stops.map((k) => <div key={k} className="mkt-notice" role="note" data-copy={k}>{copy(k, { n: status.epoch })}</div>)}
          <div className="mkt-muted mkt-xs" data-copy="settings.note">{copy('settings.note')}</div>
          {err ? <ErrorCard err={err} onRetry={save} /> : null}
          <div className="mkt-fork mkt-gate-actions">
            <button type="button" className="ds-btn" data-copy="ctl.cancel" onClick={() => setOpen(false)}>{copy('ctl.cancel')}</button>
            <button type="button" className="ds-btn ds-primary" data-testid="mkt-settings-save" data-copy="settings.save" disabled={!rateOk || busy} onClick={save}>{busy ? copy('state.working') : copy('settings.save')}</button>
          </div>
        </div>
      )}
    </div>
  );
}
