// Plans › Funding, beside the sources: the access this node gives (other
// nodes that may pay for their plans from accounts it owns) and the access it
// asked for (consents it signed for other owners' accounts), both from the
// node's account read. Another node's buyer is added with the request that
// buyer's node signed, on exactly its terms. Removing a buyer says what it
// stops before the click; a request the owner can no longer add is said to
// be out of date, and can be signed again. Using an account a browser wallet
// owns is in WalletGrant.tsx.
import React, { useState } from 'react';
import { Card } from '../../../components/ds/Card.js';
import { Plus } from 'lucide-react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy, type CopyKey } from '../../copy.generated.js';
import { marketplaceApi } from '../../api/client.js';
import type { Consent, ConsentSigned, Grant } from '../../api/types.js';
import { fmtAt, fmtHex, fmtTrac, tracOfWei, weiOfTrac } from '../../amounts.js';
import { ErrorCard, useLoad } from '../../shared.js';
import { AccountsPending, useAccountsReload } from '../../parts/accounts.js';
import { Consequence } from '../../parts/Confirm.js';
import { CopyButton } from '../../parts/CopyButton.js';
import { Facts } from '../../parts/Item.js';

const DAY = 86_400;

/** A grant this node gave from one of its accounts, with that account. */
type Given = Grant & { accountId: string };

/** The limit and expiry of a grant, as typed: TRAC per epoch and days from now. */
export function LimitFields({ limit, days, setLimit, setDays }: { limit: string; days: string; setLimit: (v: string) => void; setDays: (v: string) => void }): React.ReactElement {
  return (
    <span className="mkt-fork">
      <label className="mkt-xs"><span data-copy="treasury.limit">{copy('treasury.limit')}</span>{' '}
        <input className="ds-input mkt-input mkt-input--short" inputMode="decimal" value={limit} data-testid="mkt-grant-limit" onChange={(e) => setLimit(e.target.value)} />{' '}
        <span data-copy="treasury.limit.unit">{copy('treasury.limit.unit')}</span></label>
      <label className="mkt-xs"><span data-copy="treasury.expiry">{copy('treasury.expiry')}</span>{' '}
        <input className="ds-input mkt-input mkt-input--short" inputMode="numeric" value={days} data-testid="mkt-grant-days" onChange={(e) => setDays(e.target.value)} />{' '}
        <span data-copy="treasury.expiry.unit">{copy('treasury.expiry.unit')}</span></label>
    </span>
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isDecimal = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v);

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * A buyer's signed request, as its node gives it to copy (Plans › Funding):
 * the terms the buyer signed (account, buyer wallet, limit per epoch, expiry
 * and the account's grant nonce), their digest and the buyer's signature.
 * Null for anything else.
 */
export function consentOf(text: string): Consent | null {
  const v = parsed(text);
  if (!isRecord(v) || !isRecord(v.terms)) return null;
  const t = v.terms;
  const valid = isDecimal(t.accountId) && typeof t.buyer === 'string' && /^0x[0-9a-fA-F]{40}$/.test(t.buyer) && isDecimal(t.maxCostPerEpoch)
    && Number.isSafeInteger(t.expiresAt) && isDecimal(t.nonce)
    && typeof v.digest === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v.digest)
    && typeof v.buyerSignature === 'string' && /^0x(?:[0-9a-fA-F]{2})+$/.test(v.buyerSignature);
  if (!valid) return null;
  const terms = { accountId: t.accountId, buyer: t.buyer, maxCostPerEpoch: t.maxCostPerEpoch, expiresAt: t.expiresAt, nonce: t.nonce } as Consent['terms'];
  return { terms, digest: v.digest as string, buyerSignature: v.buyerSignature as string };
}

/** Why a pasted request cannot be added: not a buyer's signed request, for an account this node does not own, or expired. */
function consentProblem(consent: Consent | null, accounts: string[], now: number): CopyKey | null {
  if (!consent) return 'grants.consent.invalid';
  if (!accounts.includes(consent.terms.accountId)) return 'grants.consent.account';
  return consent.terms.expiresAt <= now ? 'grants.consent.expired' : null;
}

/** Adding another node's buyer from the request it signed, or (`initial`) changing a grant's limit and expiry. */
function GrantForm({ accounts, initial, onDone, onCancel }: {
  /** The accounts this node owns. */
  accounts: string[];
  /** A grant to change; absent: a new buyer. */
  initial?: Given;
  onDone: () => void; onCancel: () => void;
}): React.ReactElement {
  const [pasted, setPasted] = useState('');
  const [limit, setLimit] = useState(initial ? initial.maxCostPerEpochTrac.replace(/\.0$/, '') : '5');
  const [days, setDays] = useState('30');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const now = Math.floor(Date.now() / 1000);
  const wei = weiOfTrac(limit);
  const d = Number(days);
  // Held in this form only: a request is never written anywhere else.
  const consent = initial || pasted.trim() === '' ? null : consentOf(pasted.trim());
  const problem = initial || pasted.trim() === '' ? null : consentProblem(consent, accounts, now);
  const ok = initial ? !!wei && Number.isInteger(d) && d > 0 : !!consent && problem === null;
  const send = () => {
    if (!ok || busy) return;
    setBusy(true); setErr(null);
    const sent = initial
      ? marketplaceApi.setBuyerLimits(initial.accountId, initial.buyer, { maxCostPerEpoch: wei!.toString(), expiresAt: now + d * DAY })
      // The terms as the buyer signed them, with its signature: the contract adds the buyer only if they match.
      : marketplaceApi.addBuyer(consent!.terms.accountId, {
        buyer: consent!.terms.buyer, maxCostPerEpoch: consent!.terms.maxCostPerEpoch, expiresAt: consent!.terms.expiresAt, buyerSignature: consent!.buyerSignature,
      });
    sent.then(onDone).catch(setErr).finally(() => setBusy(false));
  };
  return (
    <div className="ds-card-nested mkt-form" data-testid="mkt-grant-form">
      {initial ? <LimitFields limit={limit} days={days} setLimit={setLimit} setDays={setDays} /> : (
        <>
          <label className="mkt-field mkt-field--stack"><span data-copy="grants.consent">{copy('grants.consent')}</span>
            <textarea className="ds-input mkt-input mkt-mono" rows={4} value={pasted} spellCheck={false} autoComplete="off" aria-invalid={problem !== null}
              data-testid="mkt-grant-consent" onChange={(e) => setPasted(e.target.value)} /></label>
          <p className="mkt-muted mkt-xs" data-copy="grants.consent.help">{copy('grants.consent.help')}</p>
          {problem && (
            <div className="mkt-xs" role="alert" data-testid="mkt-grant-consent-problem" data-copy={problem}>
              {copy(problem, { id: consent?.terms.accountId ?? '', t: consent ? fmtAt(consent.terms.expiresAt) : '' })}
            </div>
          )}
          {consent && !problem && (
            <>
              <Facts testId="mkt-grant-terms" rows={[
                { key: 'grants.account', value: consent.terms.accountId },
                { key: 'grants.buyer', value: <span className="mkt-mono">{consent.terms.buyer}</span> },
                { key: 'grants.col.limit', value: copy('ov.trac', { trac: tracOfWei(consent.terms.maxCostPerEpoch) }) },
                { key: 'grants.col.until', value: fmtAt(consent.terms.expiresAt) },
              ]} />
              <p className="mkt-muted mkt-xs" data-copy="grants.consent.terms">{copy('grants.consent.terms')}</p>
            </>
          )}
        </>
      )}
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
  useAccountsReload(a);
  const [form, setForm] = useState<{ edit?: Given } | null>(null);
  const [removing, setRemoving] = useState<Given | null>(null);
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
      <Card data-testid="mkt-grants-given">
        <div className="mkt-cardhead">
          <h2 data-copy="grants.given">{copy('grants.given')}</h2>
          {ownedAccounts.length > 0 && !form && <button type="button" className="ds-btn" data-testid="mkt-grant-add" data-copy="grants.add" onClick={() => setForm({})}><Plus size={14} aria-hidden="true" />{copy('grants.add')}</button>}
        </div>
        <p className="mkt-muted mkt-xs" data-copy="grants.given.intro">{copy('grants.given.intro')}</p>
        {/* One form per grant: Change on another row opens that row's grant, not the last one's terms. */}
        {form && <GrantForm key={form.edit ? `${form.edit.accountId}:${form.edit.buyer}` : 'new'} accounts={ownedAccounts} initial={form.edit}
          onCancel={() => setForm(null)} onDone={() => { setForm(null); a.reload(); }} />}
        {a.err && !a.data ? <ErrorCard err={a.err} onRetry={a.reload} /> : null}
        {a.data && <AccountsPending answer={a.data} />}
        {a.data && !a.data.accountsPending && given.length === 0 && <div className="mkt-muted mkt-sm" data-copy="grants.given.none">{copy('grants.given.none')}</div>}
        {a.data && given.length > 0 && (
          <div className="ds-table-scroll">
            <table className="data-table mkt-rows">
              <thead><tr>
                {(['grants.col.buyer', 'grants.col.account', 'grants.col.limit', 'grants.col.until', 'grants.col.used'] as const).map((k) => <th key={k} className={k === 'grants.col.limit' || k === 'grants.col.used' ? 'ds-num' : undefined} data-copy={k}>{copy(k, { n: epoch })}</th>)}
                <th><span className="v10-sr-only" data-copy="grants.col.actions">{copy('grants.col.actions')}</span></th>
              </tr></thead>
              <tbody>
                {given.map((x) => (
                  <tr key={`${x.accountId}:${x.buyer}`} data-testid={`mkt-grant-${x.buyer}`}>
                    <td>{x.buyerName ? <div>{x.buyerName}</div> : null}<span className="mkt-mono mkt-muted" title={x.buyer}>{fmtHex(x.buyer)}</span></td>
                    <td>{x.accountId}</td>
                    <td className="ds-num">{copy('ov.trac', { trac: fmtTrac(x.maxCostPerEpoch) })}</td>
                    <td className="mkt-wrap">{fmtAt(x.expiresAt)}</td>
                    <td className="ds-num">{x.usedThisEpoch !== undefined ? copy('ov.trac', { trac: fmtTrac(x.usedThisEpoch) }) : <span className="mkt-muted" data-copy="grants.used.unknown">{copy('grants.used.unknown')}</span>}</td>
                    <td>
                      <span className="mkt-fork mkt-nowrap">
                        <button type="button" className="ds-btn ds-sm" data-testid={`mkt-grant-change-${x.buyer}`} data-copy="grants.change" onClick={() => setForm({ edit: x })}>{copy('grants.change')}</button>
                        <button type="button" className="ds-btn ds-danger ds-sm" data-testid={`mkt-grant-remove-${x.buyer}`} data-copy="grants.remove" disabled={busy === `${x.accountId}:${x.buyer}`} onClick={() => setRemoving(x)}>
                            {busy === `${x.accountId}:${x.buyer}` ? copy('state.working') : copy('grants.remove')}
                          </button>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {removing && (
          <Consequence testId={`mkt-grant-remove-${removing.buyer}`} label="grants.remove" confirm="grants.remove.yes" consequence="grants.remove.consequence"
            vars={{ name: removing.buyerName ?? fmtHex(removing.buyer), id: removing.accountId }} onCancel={() => setRemoving(null)} onConfirm={() => { setRemoving(null); remove(removing); }} />
        )}
        {err ? <ErrorCard err={err} /> : null}
        <p className="mkt-muted mkt-xs" data-copy="grants.given.note">{copy('grants.given.note')}</p>
      </Card>

      <Card data-testid="mkt-grants-asked">
        <h2 data-copy="grants.asked">{copy('grants.asked')}</h2>
        {a.data && !asked && <div className="mkt-muted mkt-sm" data-testid="mkt-asked-absent" data-copy="grants.asked.absent">{copy('grants.asked.absent')}</div>}
        {asked && asked.length === 0 && <div className="mkt-muted mkt-sm" data-copy="grants.asked.none">{copy('grants.asked.none')}</div>}
        {asked?.map((x) => (
          <div key={`${x.accountId}:${x.at}`} className="mkt-payrow" data-testid={`mkt-asked-${x.accountId}`} data-state={x.state}>
            <span className="mkt-figure mkt-muted">{fmtAt(x.at)}</span>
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
      </Card>
    </>
  );
}
