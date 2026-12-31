// Plans › Funding: use an account a browser wallet owns, in three steps. The
// node prepares what the wallet sends (service spending turned on when it is
// off, then the grant with this node's consent, signed at the account's grant
// nonce), the wallet sends it, and the node reads the result on chain. A
// consent whose nonce the account has moved past meanwhile is out of date:
// the contract would refuse it, so nothing is sent and the page offers to
// prepare it again. The node never holds the wallet's key; this build
// connects only the fixture node's sample wallet.
import React, { useState } from 'react';
import { Note } from '../../../components/ds/Note.js';
import { RefreshCw, Wallet } from 'lucide-react';
import { copy, type CopyKey } from '../../copy.generated.js';
import { pendingApi } from '../../api/pending-client.js';
import type { WalletAccountsAnswer, WalletGrantPrepared, WalletTx } from '../../api/pending-types.js';
import { connectWallet, sendFromWallet } from '../../api/sample-wallet.js';
import { onFixtureNode } from '../../api/fixture-mode.js';
import { fmtAt, fmtHex, fmtTrac, weiOfTrac } from '../../amounts.js';
import { ErrorCard } from '../../shared.js';
import { LimitFields } from './Grants.js';

type WalletAccount = WalletAccountsAnswer['accounts'][number];

/** Where the flow stands: picking the terms, a prepared grant with how many of its transactions landed, or what the read found. */
type Step =
  | { kind: 'pick' }
  | { kind: 'prepared'; prepared: WalletGrantPrepared; sent: number }
  | { kind: 'stale'; accountId: string }
  | { kind: 'notyet'; prepared: WalletGrantPrepared };

const DAY = 86_400;
const TX_KEY: Record<WalletTx['purpose'], CopyKey> = { 'service-spending': 'wallet.tx.service-spending', 'add-buyer': 'wallet.tx.add-buyer' };

/** The account's line in the picker: its discount and window, and service spending when it is off. */
const accountLine = (a: WalletAccount) => copy(a.serviceSpending ? 'wallet.account' : 'wallet.account.off', { id: a.accountId, pct: a.discountBps / 100, left: fmtTrac(a.baseRemaining) });

export function WalletGrant({ onAdded }: { onAdded: () => void }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [owner, setOwner] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<WalletAccount[] | null>(null);
  const [accountId, setAccountId] = useState('');
  const [limit, setLimit] = useState('10');
  const [days, setDays] = useState('30');
  const [step, setStep] = useState<Step>({ kind: 'pick' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState<{ accountId: string; fromEpoch: number } | null>(null);

  const readAccounts = (address: string) => pendingApi.walletAccounts(address).then((r) => { setAccounts(r.accounts); return r.accounts; });
  const connect = () => {
    setErr(null);
    let address: string;
    try { address = connectWallet(); } catch (e) { setErr(e); return; }
    setBusy(true);
    readAccounts(address).then((list) => { setOwner(address); setAccountId(list[0]?.accountId ?? ''); }).catch(setErr).finally(() => setBusy(false));
  };
  const wei = weiOfTrac(limit);
  const d = Number(days);
  const termsOk = !!wei && Number.isInteger(d) && d > 0;

  const prepare = () => {
    if (!owner || !termsOk || busy) return;
    setBusy(true); setErr(null);
    pendingApi.walletGrant(accountId, { owner, maxCostPerEpoch: wei!.toString(), expiresAt: Math.floor(Date.now() / 1000) + d * DAY })
      .then((prepared) => setStep({ kind: 'prepared', prepared, sent: 0 })).catch(setErr).finally(() => setBusy(false));
  };
  /** The account as the chain has it now: the grant added, the consent out of date, or neither yet. */
  const check = async (prepared: WalletGrantPrepared): Promise<void> => {
    const a = (await readAccounts(prepared.owner)).find((x) => x.accountId === prepared.accountId);
    const g = a?.grant;
    if (g?.live && g.maxCostPerEpoch === prepared.consent.terms.maxCostPerEpoch && g.expiresAt === prepared.consent.terms.expiresAt) {
      setDone({ accountId: prepared.accountId, fromEpoch: prepared.fromEpoch }); setStep({ kind: 'pick' }); setOpen(false); onAdded();
      return;
    }
    if (a && a.grantNonce !== prepared.consent.terms.nonce) { setStep({ kind: 'stale', accountId: prepared.accountId }); return; }
    setStep({ kind: 'notyet', prepared });
  };
  const send = async (prepared: WalletGrantPrepared, from: number): Promise<void> => {
    if (busy) return;
    setBusy(true); setErr(null);
    try {
      // The contract refuses a consent at a nonce the account has moved past: read it first, and send nothing then.
      const before = (await readAccounts(prepared.owner)).find((x) => x.accountId === prepared.accountId);
      if (before && before.grantNonce !== prepared.consent.terms.nonce) { setStep({ kind: 'stale', accountId: prepared.accountId }); return; }
      for (let i = from; i < prepared.transactions.length; i++) {
        const sent = await sendFromWallet(prepared.accountId, prepared.transactions[i]!);
        // A transaction the chain refused: the read below says why.
        if (!sent.landed) break;
        setStep({ kind: 'prepared', prepared, sent: i + 1 });
      }
      await check(prepared);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => { setOpen(false); setStep({ kind: 'pick' }); setErr(null); };

  const terms = (p: WalletGrantPrepared) => ({ id: p.accountId, limit: fmtTrac(p.consent.terms.maxCostPerEpoch), t: fmtAt(p.consent.terms.expiresAt) });
  return (
    <div className="mkt-walletgrant" data-testid="mkt-wallet-grant">
      <div className="mkt-fork">
        <button type="button" className="ds-btn" data-testid="mkt-wallet-grant-open" data-copy="wallet.use" aria-expanded={open} onClick={() => (open ? cancel() : setOpen(true))}>{copy('wallet.use')}</button>
        <span className="mkt-muted mkt-xs" data-copy="wallet.use.note">{copy('wallet.use.note')}</span>
      </div>
      {done && <div className="mkt-yours" role="status" data-testid="mkt-wallet-grant-done" data-copy="wallet.done">{copy('wallet.done', { id: done.accountId, n: done.fromEpoch })}</div>}
      {open && (
        <div className="ds-card-nested mkt-form" data-testid="mkt-wallet-grant-form" data-step={step.kind}>
          {!owner ? (
            <div className="mkt-fork">
              <button type="button" className="ds-btn" data-testid="mkt-wallet-connect" data-copy="wallet.connect" disabled={busy} onClick={connect}>{busy ? copy('state.working') : <><Wallet size={14} aria-hidden="true" />{copy('wallet.connect')}</>}</button>
              {onFixtureNode() && <span className="mkt-muted mkt-xs" data-copy="wallet.sample">{copy('wallet.sample')}</span>}
            </div>
          ) : (
            <>
              <div className="mkt-sm" data-copy="wallet.connected">{copy('wallet.connected', { wallet: fmtHex(owner) })}</div>
              {accounts && accounts.length === 0 && <div className="mkt-muted mkt-xs" data-copy="wallet.none">{copy('wallet.none')}</div>}
              {step.kind === 'pick' && accounts && accounts.length > 0 && (
                <>
                  <label className="mkt-field"><span data-copy="grants.account">{copy('grants.account')}</span>
                    <select className="ds-input mkt-input" value={accountId} data-testid="mkt-wallet-account" onChange={(e) => setAccountId(e.target.value)}>
                      {accounts.map((a) => <option key={a.accountId} value={a.accountId}>{accountLine(a)}</option>)}
                    </select></label>
                  <LimitFields limit={limit} days={days} setLimit={setLimit} setDays={setDays} />
                  <div className="mkt-muted mkt-xs" data-copy="wallet.prepare.note">{copy('wallet.prepare.note')}</div>
                  <div className="mkt-fork mkt-gate-actions">
                    <button type="button" className="ds-btn" data-copy="ctl.cancel" onClick={cancel}>{copy('ctl.cancel')}</button>
                    <button type="button" className="ds-btn ds-primary" data-testid="mkt-wallet-prepare" data-copy="wallet.prepare" disabled={!termsOk || busy} onClick={prepare}>{busy ? copy('state.working') : copy('wallet.prepare')}</button>
                  </div>
                </>
              )}
              {step.kind === 'prepared' && (
                <>
                  <div className="mkt-sm" data-copy={step.prepared.transactions.length === 1 ? 'wallet.steps.one' : 'wallet.steps'}>
                    {copy(step.prepared.transactions.length === 1 ? 'wallet.steps.one' : 'wallet.steps', { n: step.prepared.transactions.length })}
                  </div>
                  <ol className="mkt-steps" data-testid="mkt-wallet-txs">
                    {step.prepared.transactions.map((t, i) => {
                      const state = i < step.sent ? 'done' : i === step.sent ? 'now' : 'todo';
                      return (
                        <li key={t.purpose} className={`mkt-step ${state}`} data-state={state} aria-current={state === 'now' ? 'step' : undefined}>
                          <span className="mkt-step-n" aria-hidden>{i + 1}</span>
                          <span data-copy={TX_KEY[t.purpose]}>{copy(TX_KEY[t.purpose], terms(step.prepared))}</span>
                        </li>
                      );
                    })}
                  </ol>
                  <div className="mkt-muted mkt-xs" data-copy="wallet.sign.note">{copy('wallet.sign.note')}</div>
                  <div className="mkt-fork mkt-gate-actions">
                    <button type="button" className="ds-btn" data-copy="ctl.cancel" onClick={cancel}>{copy('ctl.cancel')}</button>
                    <button type="button" className="ds-btn ds-primary" data-testid="mkt-wallet-sign" data-copy="wallet.sign" disabled={busy} onClick={() => { void send(step.prepared, step.sent); }}>{busy ? copy('state.working') : copy('wallet.sign')}</button>
                  </div>
                </>
              )}
              {step.kind === 'stale' && (
                <Note role="note" data-testid="mkt-wallet-stale">
                  <span data-copy="wallet.stale">{copy('wallet.stale', { id: step.accountId })}</span>
                  <button type="button" className="ds-btn ds-sm" data-testid="mkt-wallet-prepare-again" data-copy="wallet.prepare.again" disabled={busy} onClick={prepare}>{busy ? copy('state.working') : <><RefreshCw size={12} aria-hidden="true" />{copy('wallet.prepare.again')}</>}</button>
                </Note>
              )}
              {step.kind === 'notyet' && (
                <Note role="note" data-testid="mkt-wallet-notyet">
                  <span data-copy="wallet.notyet">{copy('wallet.notyet', { id: step.prepared.accountId })}</span>
                  <button type="button" className="ds-btn ds-sm" data-testid="mkt-wallet-check" data-copy="wallet.check" disabled={busy}
                    onClick={() => { const p = step.prepared; setBusy(true); check(p).catch(setErr).finally(() => setBusy(false)); }}><RefreshCw size={12} aria-hidden="true" />{copy('wallet.check')}</button>
                </Note>
              )}
            </>
          )}
          {err ? <ErrorCard err={err} /> : null}
        </div>
      )}
    </div>
  );
}
