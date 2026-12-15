// A service's price and settings, edited in its row. A price starts with an
// epoch and cannot change inside one: from the next epoch on, where it stays
// until changed, or for the next epoch only, after which the price in the
// node's settings applies again. It sits next to what the other sellers ask,
// since price is one of the ways a buyer's node ranks its sellers.
import React, { useState } from 'react';
import { copy } from '../../copy.generated.js';
import { marketplaceApi } from '../../api/client.js';
import { pendingApi } from '../../api/pending-client.js';
import type { MarketplaceStatus, SellerService } from '../../api/pending-types.js';
import { editOfPrice, usdOf, weiOfPrice } from '../../amounts.js';
import { ErrorCard } from '../../shared.js';
import { priceText, priceUnitText } from '../../parts/price.js';
import { Facts } from '../../parts/Item.js';

type SavedKey = 'services.saved' | 'services.saved.once' | 'services.saved.nextonly' | 'services.saved.settings' | 'services.saved.restart';

/** One line of what a save did. */
export interface SavedLine { key: SavedKey; vars: Record<string, string | number> }

export function ServiceEditor({ service: s, status, onClose, onSaved }: {
  service: SellerService; status: MarketplaceStatus | null; onClose: () => void;
  onSaved: (lines: SavedLine[]) => void;
}): React.ReactElement {
  const next = (status?.epoch ?? 0) + 1;
  // Its settings as saved to the node config, which may apply only once the node restarts.
  const kept = { capacity: s.pendingSettings?.capacity ?? s.capacity, tools: s.pendingSettings?.tools ?? s.tools };
  const [price, setPrice] = useState(editOfPrice(s.nextPrice, s.unit));
  const [standing, setStanding] = useState(true);
  // Settings that state no limit on calls at once (a model's may) leave the field empty.
  const [capacity, setCapacity] = useState(kept.capacity === null ? '' : String(kept.capacity));
  const [tools, setTools] = useState(!!kept.tools);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const wei = weiOfPrice(price, s.unit);
  // Left empty, a service without a limit keeps none: a save then names no capacity. A stated limit takes a number.
  const cap = capacity.trim() === '' ? null : Number(capacity);
  const capOk = cap === null ? kept.capacity === null : Number.isInteger(cap) && cap >= 1 && cap <= 1_024;
  const priceChanged = !!wei && (wei !== BigInt(s.nextPrice) || standing !== s.standing);
  const settingsChanged = capOk && (cap !== kept.capacity || (s.kind === 'model' && tools !== !!kept.tools));
  const save = async () => {
    if (!wei || !capOk || busy) return;
    setBusy(true); setErr(null);
    try {
      const vars = { name: s.name, n: next, price: priceText(wei, s.unit) };
      const lines: SavedLine[] = [];
      // Its settings go to the node config, which the node may apply only once it restarts.
      const edited = settingsChanged ? await pendingApi.editService(s.serviceId, { ...(cap !== null ? { capacity: cap } : {}), ...(s.kind === 'model' ? { tools } : {}) }) : null;
      // The node's price route sets the next epoch's price; a node that keeps no standing price answers without `standing`.
      const priced = priceChanged ? await marketplaceApi.setNextPrice(s.serviceId, { price: wei.toString(), standing }) : null;
      if (priced) lines.push({ key: !standing ? 'services.saved.once' : priced.standing === true ? 'services.saved' : 'services.saved.nextonly', vars });
      if (edited) lines.push({ key: edited.restartNeeded ? 'services.saved.restart' : 'services.saved.settings', vars });
      onSaved(lines);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  const others = s.others === null ? copy('services.position.unknown')
    : s.others.length
      ? copy('editor.others', { list: s.others.map((o) => copy('editor.other', { seller: o.seller, price: priceText(o.price, s.unit) })).join(' · ') })
      : copy('editor.others.none');
  return (
    <div className="ds-card-nested mkt-form mkt-editor" data-testid={`mkt-svc-editor-${s.serviceId}`}>
      <h3 data-copy="editor.title">{copy('editor.title', { name: s.name })}</h3>
      <label className="mkt-field">
        <span data-copy={s.unit === 'call' ? 'editor.price.call' : 'editor.price.token'}>{copy(s.unit === 'call' ? 'editor.price.call' : 'editor.price.token')}</span>
        <span>
          <input className="ds-input mkt-input mkt-input--short mkt-mono" inputMode="decimal" value={price} aria-invalid={!wei} data-testid="mkt-editor-price" onChange={(e) => setPrice(e.target.value)} />{' '}
          <span className="mkt-muted mkt-xs">{priceUnitText(s.unit)}</span>
          {wei && status?.fx.tracUsd != null && s.unit === 'call' ? <span className="mkt-muted mkt-xs"> {usdOf(wei, status.fx.tracUsd)}</span> : null}
        </span>
      </label>
      {!wei && <div className="mkt-errline mkt-xs" data-copy="operate.price.invalid">{copy('operate.price.invalid')}</div>}
      <p className="mkt-muted mkt-xs" data-copy="editor.others">{others} {copy('editor.route')}</p>
      <div className="mkt-choices" role="radiogroup" aria-label={copy('start.label')}>
        <label className={`mkt-choice${standing ? ' on' : ''}`} data-testid="mkt-editor-standing">
          <input type="radio" name={`price-${s.serviceId}`} checked={standing} onChange={() => setStanding(true)} />
          <span className="mkt-choice-text"><strong data-copy="editor.standing">{copy('editor.standing', { n: next })}</strong><span className="mkt-muted mkt-xs" data-copy="editor.standing.body">{copy('editor.standing.body')}</span></span>
        </label>
        <label className={`mkt-choice${!standing ? ' on' : ''}`} data-testid="mkt-editor-once">
          <input type="radio" name={`price-${s.serviceId}`} checked={!standing} onChange={() => setStanding(false)} />
          <span className="mkt-choice-text"><strong data-copy="editor.once">{copy('editor.once', { n: next })}</strong><span className="mkt-muted mkt-xs" data-copy="editor.once.body">{copy('editor.once.body')}</span></span>
        </label>
      </div>
      <label className="mkt-field">
        <span data-copy="editor.capacity">{copy('editor.capacity')}</span>
        <input className="ds-input mkt-input mkt-input--short mkt-mono" inputMode="numeric" value={capacity} aria-invalid={!capOk} data-testid="mkt-editor-capacity" onChange={(e) => setCapacity(e.target.value)}
          placeholder={kept.capacity === null ? copy('capacity.none') : undefined} />
      </label>
      {s.kind === 'model' && (
        <label className="mkt-check"><input type="checkbox" checked={tools} data-testid="mkt-editor-tools" onChange={(e) => setTools(e.target.checked)} /><span data-copy="editor.tools">{copy('editor.tools')}</span></label>
      )}
      <p className="mkt-muted mkt-xs" data-copy="editor.note">{copy('editor.note', { n: next })}</p>
      {err ? <ErrorCard err={err} onRetry={() => { void save(); }} /> : null}
      <div className="mkt-fork mkt-gate-actions">
        <button type="button" className="ds-btn" data-copy="ctl.cancel" onClick={onClose}>{copy('ctl.cancel')}</button>
        <button type="button" className="ds-btn ds-primary" data-testid="mkt-editor-save" data-copy="editor.save" disabled={busy || !wei || !capOk || (!priceChanged && !settingsChanged)} onClick={() => { void save(); }}>
          {busy ? copy('state.working') : copy('editor.save')}
        </button>
      </div>
    </div>
  );
}

/** The offer as published: its Knowledge Asset, how long it is valid, when it was signed, and what it states. */
export function ViewOffer({ service: s, signedAt, onClose }: { service: SellerService; signedAt: string; onClose: () => void }): React.ReactElement {
  return (
    <div className="ds-card-nested mkt-form" data-testid={`mkt-svc-offerview-${s.serviceId}`}>
      <h3 data-copy="offer.title">{copy('offer.title', { name: s.name })}</h3>
      <Facts rows={[
        { key: 'offer.asset', value: s.offer?.kaId ?? '—' },
        { key: 'offer.until', value: copy('offer.until.value', { n: s.offer?.validUntilEpoch ?? '—' }) },
        { key: 'offer.signed', value: signedAt },
        { key: 'offer.sells', value: <span className="mkt-mono" title={s.target}>{s.target}</span> },
        { key: 'offer.price', value: priceText(s.price, s.unit) },
        { key: 'offer.capacity', value: s.capacity === null ? copy('capacity.none') : String(s.capacity) },
      ]} />
      <p className="mkt-muted mkt-xs" data-copy="offer.note">{copy('offer.note')}</p>
      <div className="mkt-fork"><button type="button" className="ds-btn" data-copy="ctl.done" onClick={onClose}>{copy('ctl.done')}</button></div>
    </div>
  );
}
