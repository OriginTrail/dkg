// Plans › Funding, beside the sources: the access this node gives (other
// nodes that may pay for their plans from accounts it owns) and the access it
// asked for (consents it signed for other owners' accounts), both from the
// node's account read. Removing a buyer says what it stops before the
// click; a request the owner can no longer add is said to be out of date,
// and can be signed again. Using an account a browser wallet owns is in
// WalletGrant.tsx.
import React, { useState } from 'react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy } from '../../copy.generated.js';
import { marketplaceApi } from '../../api/client.js';
import type { ConsentSigned, Grant } from '../../api/types.js';
import { fmtAt, fmtHex, fmtTrac, weiOfTrac } from '../../amounts.js';
import { ErrorCard, useLoad } from '../../shared.js';
import { DestructiveAction } from '../../parts/Confirm.js';
import { CopyButton } from '../../parts/CopyButton.js';

const DAY = 86_400;

/** A grant this node gave from one of its accounts, with that account. */
type Given = Grant & { accountId: string };

/** The limit and expiry of a grant, as typed: TRAC per epoch and days from now. */
export function LimitFields({ limit, days, setLimit, setDays }: { limit: string; days: string; setLimit: (v: string) => void; setDays: (v: string) => void }): React.ReactElement {
  return (
    <span className="mkt-fork">
      <label className="mkt-xs"><span data-copy="treasury.limit">{copy('treasury.limit')}</span>{' '}
        <input className="ds-input mkt-input mkt-input--short mkt-mono" inputMode="decimal" value={limit} data-testid="mkt-grant-limit" onChange={(e) => setLimit(e.target.value)} />{' '}
        <span data-copy="treasury.limit.unit">{copy('treasury.limit.unit')}</span></label>
      <label className="mkt-xs"><span data-copy="treasury.expiry">{copy('treasury.expiry')}</span>{' '}
        <input className="ds-input mkt-input mkt-input--short mkt-mono" inputMode="numeric" value={days} data-testid="mkt-grant-days" onChange={(e) => setDays(e.target.value)} />{' '}
        <span data-copy="treasury.expiry.unit">{copy('treasury.expiry.unit')}</span></label>
    </span>
  );
}

function GrantForm({ accounts, initial, onDone, onCancel }: {
  accounts: string[];
  /** A grant to change; absent: a new buyer. */
  initial?: Given;
  onDone: () => void; onCancel: () => void;
}): React.ReactElement {
  const [accountId, setAccountId] = useState(initial?.accountId ?? accounts[0] ?? '');
  const [buyer, setBuyer] = useState(initial?.buyer ?? '');
  const [limit, setLimit] = useState(initial ? initial.maxCostPerEpochTrac.replace(/\.0$/, '') : '5');
  const [days, setDays] = useState('30');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const wei = weiOfTrac(limit);
  const d = Number(days);
  const addressOk = /^0x[0-9a-fA-F]{40}$/.test(buyer);
  const ok = !!wei && Number.isInteger(d) && d > 0 && addressOk && accountId !== '';
  const send = () => {
    if (!ok || busy) return;
    const limits = { maxCostPerEpoch: wei!.toString(), expiresAt: Math.floor(Date.now() / 1000) + d * DAY };
    setBusy(true); setErr(null);
    (initial ? marketplaceApi.setBuyerLimits(accountId, buyer, limits) : marketplaceApi.addBuyer(accountId, { ...limits, buyer }))
      .then(onDone).catch(setErr).finally(() => setBusy(false));
  };
  return (
    <div className="ds-card-nested mkt-form" data-testid="mkt-grant-form">
      {!initial && (
        <>
          <label className="mkt-field"><span data-copy="grants.account">{copy('grants.account')}</span>
            <select className="ds-input mkt-input" value={accountId} data-testid="mkt-grant-account" onChange={(e) => setAccountId(e.target.value)}>
              {accounts.map((a) => <option key={a} value={a}>{copy('treasury.account', { id: a })}</option>)}
            </select></label>
          <label className="mkt-field"><span data-copy="grants.buyer">{copy('grants.buyer')}</span>
            <input className="ds-input mkt-input mkt-mono" value={buyer} placeholder="0x…" aria-invalid={buyer !== '' && !addressOk} data-testid="mkt-grant-buyer" onChange={(e) => setBuyer(e.target.value.trim())} /></label>
        </>
      )}
      <LimitFields limit={limit} days={days} setLimit={setLimit} setDays={setDays} />
      <div className="mkt-muted mkt-xs" data-copy="treasury.tx.note">{copy('treasury.tx.note')}</div>
      {err ? <ErrorCard err={err} onRetry={send} /> : null}
      <div className="mkt-fork mkt-gate-actions">
        <button type="button" className="ds-btn" data-copy="ctl.cancel" onClick={onCancel}>{copy('ctl.cancel')}</button>
        <button type="button" className="ds-btn ds-primary" data-testid="mkt-grant-send" data-copy={initial ? 'treasury.limits.cta' : 'grants.add.cta'} disabled={!ok || busy} onClick={send}>
          {busy ? copy('state.working') : copy(initial ? 'treasury.limits.cta' : 'grants.add.cta')}
        </button>
      </div>
    </div>
  );
}

export function GrantsPanel({ ownedAccounts, epoch }: { ownedAccounts: string[]; epoch: number }): React.ReactElement {
  const a = useLoad(() => marketplaceApi.accounts());
  const [form, setForm] = useState<{ edit?: Given } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  // The grants on accounts this node owns, but for the one to its own buyer wallet.
  const given: Given[] = (a.data?.accounts ?? []).filter((x) => x.ownedByNode)
    .flatMap((x) => x.buyerWallets.filter((g) => g.live && g.buyer.toLowerCase() !== x.grant?.buyer.toLowerCase()).map((g) => ({ ...g, accountId: x.accountId })));
  // A node that keeps no consents it signed answers without them.
  const asked = a.data?.consents;
  const remove = (x: Given) => {
    if (busy) return;
    setBusy(`${x.accountId}:${x.buyer}`); setErr(null);
    marketplaceApi.removeBuyer(x.accountId, x.buyer).then(() => a.reload()).catch(setErr).finally(() => setBusy(null));
  };
  const signAgain = (x: ConsentSigned) => {
    if (busy) return;
    setBusy(`ask:${x.accountId}`); setErr(null);
    marketplaceApi.buyerConsent(x.accountId, { maxCostPerEpoch: x.maxCostPerEpoch, expiresAt: x.expiresAt }).then(() => a.reload()).catch(setErr).finally(() => setBusy(null));
  };
  const askedKey = (x: ConsentSigned) => (x.state === 'added' ? 'grants.asked.added' : x.state === 'stale' ? 'grants.asked.stale' : 'grants.asked.waiting');
  return (
    <>
      <div className="ds-card mkt-card" data-testid="mkt-grants-given">
        <div className="mkt-cardhead">
          <h2 data-copy="grants.given">{copy('grants.given')}</h2>
          {ownedAccounts.length > 0 && !form && <button type="button" className="ds-btn" data-testid="mkt-grant-add" data-copy="grants.add" onClick={() => setForm({})}>{copy('grants.add')}</button>}
        </div>
        <p className="mkt-muted mkt-xs" data-copy="grants.given.intro">{copy('grants.given.intro')}</p>
        {/* One form per grant: Change on another row opens that row's grant, not the last one's terms. */}
        {form && <GrantForm key={form.edit ? `${form.edit.accountId}:${form.edit.buyer}` : 'new'} accounts={ownedAccounts} initial={form.edit}
          onCancel={() => setForm(null)} onDone={() => { setForm(null); a.reload(); }} />}
        {a.err && !a.data ? <ErrorCard err={a.err} onRetry={a.reload} /> : null}
        {a.data && given.length === 0 && <div className="mkt-muted mkt-sm" data-copy="grants.given.none">{copy('grants.given.none')}</div>}
        {a.data && given.length > 0 && (
          <div className="ds-table-scroll">
            <table className="data-table">
              <thead><tr>
                {(['grants.col.buyer', 'grants.col.account', 'grants.col.limit', 'grants.col.until', 'grants.col.used'] as const).map((k) => <th key={k} className={k === 'grants.col.limit' || k === 'grants.col.used' ? 'ds-num' : undefined} data-copy={k}>{copy(k, { n: epoch })}</th>)}
                <th><span className="v10-sr-only" data-copy="grants.col.actions">{copy('grants.col.actions')}</span></th>
              </tr></thead>
              <tbody>
                {given.map((x) => (
                  <tr key={`${x.accountId}:${x.buyer}`} data-testid={`mkt-grant-${x.buyer}`}>
                    <td>{x.buyerName ? <>{x.buyerName} </> : null}<span className="mkt-mono mkt-muted" title={x.buyer}>{fmtHex(x.buyer)}</span></td>
                    <td className="mkt-mono">{x.accountId}</td>
                    <td className="ds-num">{copy('ov.trac', { trac: fmtTrac(x.maxCostPerEpoch) })}</td>
                    <td>{fmtAt(x.expiresAt)}</td>
                    <td className="ds-num">{x.usedThisEpoch !== undefined ? copy('ov.trac', { trac: fmtTrac(x.usedThisEpoch) }) : <span className="mkt-muted" data-copy="grants.used.unknown">{copy('grants.used.unknown')}</span>}</td>
                    <td>
                      <span className="mkt-fork mkt-nowrap">
                        <button type="button" className="ds-btn ds-sm" data-testid={`mkt-grant-change-${x.buyer}`} data-copy="grants.change" onClick={() => setForm({ edit: x })}>{copy('grants.change')}</button>
                        <DestructiveAction testId={`mkt-grant-remove-${x.buyer}`} label="grants.remove" confirm="grants.remove.yes" consequence="grants.remove.consequence"
                          vars={{ name: x.buyerName ?? fmtHex(x.buyer), id: x.accountId }} busy={busy === `${x.accountId}:${x.buyer}`} onConfirm={() => remove(x)} />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {err ? <ErrorCard err={err} /> : null}
        <p className="mkt-muted mkt-xs" data-copy="grants.given.note">{copy('grants.given.note')}</p>
      </div>

      <div className="ds-card mkt-card" data-testid="mkt-grants-asked">
        <h2 data-copy="grants.asked">{copy('grants.asked')}</h2>
        {a.data && !asked && <div className="mkt-muted mkt-sm" data-testid="mkt-asked-absent" data-copy="grants.asked.absent">{copy('grants.asked.absent')}</div>}
        {asked && asked.length === 0 && <div className="mkt-muted mkt-sm" data-copy="grants.asked.none">{copy('grants.asked.none')}</div>}
        {asked?.map((x) => (
          <div key={`${x.accountId}:${x.at}`} className="mkt-payrow" data-testid={`mkt-asked-${x.accountId}`} data-state={x.state}>
            <span className="mkt-mono mkt-muted">{fmtAt(x.at)}</span>
            <span className="mkt-payrow-main">
              <strong data-copy="treasury.account">{copy('treasury.account', { id: x.accountId })}</strong>
              <span className="mkt-muted mkt-xs" data-copy={askedKey(x)}>{copy(askedKey(x), { limit: fmtTrac(x.maxCostPerEpoch), t: fmtAt(x.expiresAt) })}</span>
            </span>
            <span className="mkt-payrow-end">
              {x.state === 'added' && <Badge tone="success" data-copy="grants.asked.added.tag">{copy('grants.asked.added.tag')}</Badge>}
              {x.state === 'waiting' && <CopyButton value={JSON.stringify(x.consent)} label="treasury.consent.copy" testId={`mkt-asked-copy-${x.accountId}`} />}
              {x.state === 'stale' && (
                <>
                  <Badge tone="warning" data-copy="grants.asked.stale.tag">{copy('grants.asked.stale.tag')}</Badge>
                  <button type="button" className="ds-btn ds-sm" data-testid={`mkt-asked-again-${x.accountId}`} data-copy="grants.asked.again" disabled={busy === `ask:${x.accountId}`} onClick={() => signAgain(x)}>
                    {busy === `ask:${x.accountId}` ? copy('state.working') : copy('grants.asked.again')}
                  </button>
                </>
              )}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}
