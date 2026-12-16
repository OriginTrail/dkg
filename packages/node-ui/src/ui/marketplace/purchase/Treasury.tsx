// Where the plan is paid from: the buyer wallet (address, ETH for gas, TRAC
// and its allowance to the wallet contract) and each account it can use,
// side by side: whether the account can pay for services and why not, its
// discount, this window's allowance, the grant to this node with its limit per
// epoch and expiry, and its buyer and publisher wallets. On an account this
// node owns, the owner's actions go through the node; another owner adds the
// buyer wallet from their own wallet, with the consent the node signs here.
// With `choose`, each source that can pay carries a radio, and the plan's
// source changes from the next epoch on: the running epoch is paid already.
import { Badge } from '../../components/ds/Badge.js';
import React, { useState } from 'react';
import { Card } from '../../components/ds/Card.js';
import { copy } from '../copy.generated.js';
import { marketplaceApi } from '../api/client.js';
import { pendingApi } from '../api/pending-client.js';
import type { Account, Consent, Funding, Plan, SourceRequest, Tx } from '../api/types.js';
import { fmtAt, fmtHex, fmtTrac, weiOfTrac } from '../amounts.js';
import { ErrorCard, refusalKey, relAt } from '../shared.js';
import { DestructiveAction } from '../parts/Confirm.js';
import { CopyButton } from '../parts/CopyButton.js';
import { requestOf } from '../views/plans/PayNext.js';

const DAY = 86_400;

type Action = { kind: 'add' | 'limits' | 'consent'; accountId: string } | null;

function LimitsForm({ action, onSent, onCancel }: { action: NonNullable<Action>; onSent: (r: Tx | Consent) => void; onCancel: () => void }): React.ReactElement {
  const [limit, setLimit] = useState('20');
  const [days, setDays] = useState('30');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const wei = weiOfTrac(limit);
  const d = Number(days);
  const ok = !!wei && Number.isInteger(d) && d > 0;
  const send = () => {
    if (!ok || busy) return;
    const limits = { maxCostPerEpoch: wei!.toString(), expiresAt: Math.floor(Date.now() / 1000) + d * DAY };
    setBusy(true); setErr(null);
    const call = action.kind === 'consent' ? marketplaceApi.buyerConsent(action.accountId, limits)
      : action.kind === 'add' ? marketplaceApi.addBuyer(action.accountId, limits)
        : marketplaceApi.funding().then((f) => marketplaceApi.setBuyerLimits(action.accountId, f.buyerWallet.address, limits));
    call.then(onSent).catch(setErr).finally(() => setBusy(false));
  };
  return (
    <div className="mkt-form" data-testid="mkt-limits-form">
      <div className="mkt-fork">
        <label className="mkt-xs"><span data-copy="treasury.limit">{copy('treasury.limit')}</span>{' '}
          <input className="ds-input mkt-input mkt-input--short" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} data-testid="mkt-limit" />{' '}
          <span data-copy="treasury.limit.unit">{copy('treasury.limit.unit')}</span></label>
        <label className="mkt-xs"><span data-copy="treasury.expiry">{copy('treasury.expiry')}</span>{' '}
          <input className="ds-input mkt-input mkt-input--short" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} data-testid="mkt-limit-days" />{' '}
          <span data-copy="treasury.expiry.unit">{copy('treasury.expiry.unit')}</span></label>
      </div>
      {err ? <ErrorCard err={err} onRetry={send} /> : null}
      <div className="mkt-fork mkt-gate-actions">
        <button type="button" className="ds-btn" data-copy="gate.cancel" onClick={onCancel} disabled={busy}>{copy('gate.cancel')}</button>
        <button type="button" className="ds-btn ds-primary" data-testid="mkt-limits-send" data-copy={`treasury.${action.kind}.cta`} onClick={send} disabled={!ok || busy}>
          {busy ? copy('state.working') : copy(`treasury.${action.kind}.cta`)}
        </button>
      </div>
      {action.kind !== 'consent' && <div className="mkt-muted mkt-xs" data-copy="treasury.tx.note">{copy('treasury.tx.note')}</div>}
    </div>
  );
}

/** The radio that picks a source for the plan, where the plan's source may be chosen here. */
function Pick({ on, disabled, onPick, testId }: { on: boolean; disabled: boolean; onPick: () => void; testId: string }): React.ReactElement {
  return <input type="radio" name="plan-source" className="mkt-pick" checked={on} disabled={disabled} onChange={onPick} data-testid={testId} aria-label={copy('treasury.pick')} />;
}

function AccountRow({ a, buyerWallet, onChanged, pick }: {
  a: Account; buyerWallet: string; onChanged: () => void;
  pick?: { on: boolean; onPick: () => void };
}): React.ReactElement {
  const [action, setAction] = useState<Action>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [consent, setConsent] = useState<Consent | null>(null);
  const run = (p: Promise<Tx>) => {
    setBusy(true); setErr(null);
    p.then((t) => { setDone(t.txHash); onChanged(); }).catch(setErr).finally(() => setBusy(false));
  };
  const sent = (r: Tx | Consent) => {
    setAction(null);
    if ('buyerSignature' in r) setConsent(r);
    else { setDone(r.txHash); onChanged(); }
  };
  const spendingOff = a.refusal === 'ServiceSpendingDisabled';
  // An account that can pay has its spending on; a view that doesn't say whether it is on reads so only then.
  const spendingOn = a.serviceSpending ?? a.serviceCapable;
  const usable = a.serviceCapable && !!a.grant?.live;
  const w = a.window;
  // An account scheduled in full pays for services from its base only up to a cap per window: say what the cap leaves.
  const windowKey = w.expired ? 'treasury.window.expired' : w.baseCapped ? 'treasury.window.capped' : 'treasury.window';
  return (
    <div className={pick ? 'mkt-source mkt-source--pick' : 'mkt-source'} data-testid={`mkt-account-${a.accountId}`} data-capable={a.serviceCapable}>
      {pick && <Pick on={pick.on} disabled={!usable} onPick={pick.onPick} testId={`mkt-pick-account-${a.accountId}`} />}
      <div className="mkt-source-body">
      <div className="mkt-mhead">
        <span className="mkt-fork">
          <strong data-copy="treasury.account">{copy('treasury.account', { id: a.accountId })}</strong>
          <span className="mkt-muted mkt-xs" data-copy={a.ownedByNode ? 'treasury.owned' : 'treasury.owned.other'}>{copy(a.ownedByNode ? 'treasury.owned' : 'treasury.owned.other')}</span>
          {a.serviceCapable
            ? <Badge tone="success" data-copy="treasury.capable">{copy('treasury.capable', { pct: a.discountBps / 100 })}</Badge>
            : a.capabilityUnknown
              ? <Badge tone="warning" data-copy="treasury.unknown">{copy('treasury.unknown')}</Badge>
              : <Badge tone="danger" data-copy={refusalKey(a.refusal)}>{copy(refusalKey(a.refusal))}</Badge>}
        </span>
      </div>
      <div className="mkt-muted mkt-xs" data-copy={a.grant ? (a.grant.live ? 'treasury.grant' : 'treasury.grant.dead') : 'treasury.grant.none'}>
        {a.grant ? copy(a.grant.live ? 'treasury.grant' : 'treasury.grant.dead', { limit: fmtTrac(a.grant.maxCostPerEpoch), t: fmtAt(a.grant.expiresAt), rel: relAt(a.grant.expiresAt) }) : copy('treasury.grant.none')}
        {'. '}<span data-copy={windowKey}>{copy(windowKey, { n: w.index, base: fmtTrac(w.baseRemaining), buffer: fmtTrac(w.topUpBuffer) })}</span>
      </div>
      {!a.serviceCapable && spendingOff && !a.ownedByNode && <div className="mkt-errline mkt-xs" data-copy="treasury.fix.other">{copy('treasury.fix.other')}</div>}
      <div className="mkt-muted mkt-xs" data-copy="treasury.lists">
        {copy('treasury.lists', {
          buyers: a.buyerWallets.length ? a.buyerWallets.map((g) => `${fmtHex(g.buyer)}${g.buyer.toLowerCase() === buyerWallet.toLowerCase() ? ` (${copy('treasury.this.node')})` : ''}`).join(', ') : '—',
          publishers: a.publisherWallets.length ? a.publisherWallets.map(fmtHex).join(', ') : '—',
        })}
      </div>
      <div className="mkt-fork mkt-source-actions">
        {a.ownedByNode ? (
          <>
            {!a.grant?.live && <button type="button" className="ds-btn" data-testid={`mkt-add-buyer-${a.accountId}`} data-copy="treasury.add" onClick={() => setAction({ kind: 'add', accountId: a.accountId })} disabled={busy}>{copy('treasury.add')}</button>}
            {a.grant?.live && <button type="button" className="ds-btn" data-copy="treasury.limits" onClick={() => setAction({ kind: 'limits', accountId: a.accountId })} disabled={busy}>{copy('treasury.limits')}</button>}
            {a.grant?.live && (
              <DestructiveAction testId={`mkt-remove-buyer-${a.accountId}`} label="treasury.remove" confirm="treasury.remove.yes" consequence="treasury.remove.consequence" vars={{ id: a.accountId }} busy={busy}
                onConfirm={() => run(marketplaceApi.removeBuyer(a.accountId, a.grant!.buyer))} />
            )}
            {/* Turn spending off wherever it is on: the contracts let the owner do that under any refusal (expired, a treasury wired, a build that
                doesn't serve an account scheduled in full yet), and the node reads it apart from them. Turn it on only where the refusal is that it is
                off: under any other refusal the contracts would revert it, or the node would still refuse the account. Where the node could read
                neither, neither is offered. */}
            {(spendingOn || spendingOff) && (
              <button type="button" className="ds-btn" data-testid={`mkt-spending-${a.accountId}`} data-copy={spendingOn ? 'treasury.spending.off' : 'treasury.spending.on'}
                onClick={() => run(marketplaceApi.serviceSpending(a.accountId, !spendingOn))} disabled={busy}>{copy(spendingOn ? 'treasury.spending.off' : 'treasury.spending.on')}</button>
            )}
          </>
        ) : (
          !a.grant?.live && <button type="button" className="ds-btn" data-testid={`mkt-consent-${a.accountId}`} data-copy="treasury.consent" onClick={() => setAction({ kind: 'consent', accountId: a.accountId })}>{copy('treasury.consent')}</button>
        )}
        {busy && <span className="mkt-muted mkt-xs" data-copy="state.working">{copy('state.working')}</span>}
        {done && <span className="mkt-muted mkt-xs" data-copy="treasury.sent">{copy('treasury.sent', { tx: fmtHex(done) })}</span>}
      </div>
      {action && <LimitsForm action={action} onSent={sent} onCancel={() => setAction(null)} />}
      {consent && (
        <div className="mkt-form" data-testid="mkt-consent">
          <div className="mkt-muted mkt-xs" data-copy="treasury.consent.body">{copy('treasury.consent.body', { id: consent.terms.accountId })}</div>
          <div className="mkt-snippet" data-copy="_data">{JSON.stringify(consent, null, 1)}</div>
          <div className="mkt-fork"><CopyButton value={JSON.stringify(consent)} label="treasury.consent.copy" /></div>
        </div>
      )}
      {err ? <ErrorCard err={err} /> : null}
      </div>
    </div>
  );
}

const sourceKey = (s: SourceRequest | { kind: string; accountId?: string } | undefined) => (s?.kind === 'account' ? `account:${(s as { accountId: string }).accountId}` : 'wallet');

export function Treasury({ funding, onChanged, choose, children }: {
  funding: Funding; onChanged: () => void;
  /** The plan whose source may be picked here, from the epoch after `running` on. */
  choose?: { plan: Plan | null; running: number; onSaved: () => void };
  /** What follows the sources, inside the card: the way to use an account from a browser wallet. */
  children?: React.ReactNode;
}): React.ReactElement {
  const w = funding.buyerWallet;
  const plan = choose?.plan ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const now = sourceKey(plan?.source);
  const chosen = picked ?? now;
  const next = (choose?.running ?? funding.epoch) + 1;
  const sourceOf = (key: string): SourceRequest => (key === 'wallet' ? { kind: 'wallet' } : { kind: 'account', accountId: key.slice('account:'.length) });
  const apply = () => {
    if (!plan || !choose || busy || chosen === now) return;
    setBusy(true); setErr(null); setSaved(null);
    pendingApi.changePlan({ plan: { ...requestOf(plan), source: sourceOf(chosen) }, fromEpoch: next })
      .then(() => { setSaved(chosen); setPicked(null); choose.onSaved(); }).catch(setErr).finally(() => setBusy(false));
  };
  const pickFor = (key: string) => (choose && plan ? { on: chosen === key, onPick: () => setPicked(key) } : undefined);
  const walletPick = pickFor('wallet');
  return (
    <Card data-testid="mkt-treasury">
      <h2 data-copy="treasury.title">{copy('treasury.title')}</h2>
      <div className={walletPick ? 'mkt-source mkt-source--pick' : 'mkt-source'} data-testid="mkt-buyer-wallet">
        {walletPick && <Pick on={walletPick.on} disabled={false} onPick={walletPick.onPick} testId="mkt-pick-wallet" />}
        <div className="mkt-source-body">
        <div className="mkt-mhead">
          <span className="mkt-fork">
            <strong data-copy="treasury.wallet">{copy('treasury.wallet')}</strong>{' '}<span className="mkt-mono mkt-xs" title={w.address} data-copy="_data">{fmtHex(w.address)}</span>
          </span>
          <CopyButton value={w.address} testId="mkt-buyer-wallet-copy" />
        </div>
        <span className="mkt-sec mkt-xs" data-copy="treasury.wallet.balances">{copy('treasury.wallet.balances', { eth: w.ethEther, trac: fmtTrac(w.trac), allowance: fmtTrac(w.walletContractAllowance) })}</span>
        <span className="mkt-muted mkt-xs" data-copy="treasury.wallet.note">{copy('treasury.wallet.note')}</span>
        </div>
      </div>
      <h3 data-copy="treasury.accounts">{copy('treasury.accounts')}</h3>
      {funding.accountsPending
        ? funding.accountsError
          ? <div className="mkt-muted mkt-xs" data-copy="treasury.accounts.failed">{copy('treasury.accounts.failed', { error: funding.accountsError })}</div>
          : <div className="mkt-muted mkt-xs" data-copy="treasury.accounts.pending">{copy('treasury.accounts.pending')}</div>
        : funding.accounts.length === 0 && <div className="mkt-muted mkt-xs" data-copy="treasury.accounts.none">{copy('treasury.accounts.none')}</div>}
      {funding.accounts.map((a) => <AccountRow key={a.accountId} a={a} buyerWallet={w.address} onChanged={onChanged} pick={pickFor(`account:${a.accountId}`)} />)}
      {children}
      {choose && plan && (
        <div className="mkt-fork" data-testid="mkt-source-change">
          <span className="mkt-muted mkt-xs" data-copy="treasury.change.note">{copy('treasury.change.note', { n: next, running: choose.running })}</span>
          <button type="button" className="ds-btn ds-primary" data-testid="mkt-source-apply" data-copy="treasury.change" disabled={chosen === now || busy} onClick={apply}>{busy ? copy('state.working') : copy('treasury.change', { n: next })}</button>
        </div>
      )}
      {saved && <div className="mkt-yours" role="status" data-testid="mkt-source-saved" data-copy="treasury.changed">{copy('treasury.changed', { n: next })}</div>}
      {err ? <ErrorCard err={err} /> : null}
      <p className="mkt-muted mkt-xs" data-copy="treasury.note">{copy('treasury.note')}</p>
    </Card>
  );
}
