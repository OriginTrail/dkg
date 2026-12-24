// One confirmation: every number on this card is the node's dry run of the
// request it lists (its epoch, source, value, cost and discount), beside the
// budgets and caps of that request, the buyer wallet that sends the funding
// and its ETH for gas, and how the plan renews. It names the pool, the amount
// and the epoch it pays, and says nothing is refunded. A plan change starts
// with the next epoch and pays nothing now, unless the user also adds it to
// the running epoch, at the cost it names, from the source that funded that
// epoch, as the node pays a top-up of it. It says whether the node tops the
// budgets up automatically, up to what, from which source, and what an epoch
// can then cost at most; a limit saved applies to the running epoch at once.
// Cancel, or Confirm, which sends that same request.
import React, { useState } from 'react';
import { Card } from '../../components/ds/Card.js';
import { copy } from '../copy.generated.js';
import type { CatalogAnswer, Funding, PlanTopUps, ServiceRequest, Source, SourceRequest, Subscription } from '../api/types.js';
import { fmtHex, fmtTrac, modelName, sumWei, usdOf } from '../amounts.js';
import { ErrorCard, refusalCopy, relAt, sellerName } from '../shared.js';
import { StartChoiceField, type StartChoice } from '../parts/Confirm.js';
import { priceText } from '../parts/price.js';
import { DEFAULT_TOP_UP_LIMIT, runningTopUpCostMost, topUpCostMost, type AddNow, type Confirming } from './model.js';
import { serviceName } from '../parts/names.js';

/**
 * What a plan change would add to the running epoch, were the user to choose so: each service the
 * plan adds, at its value, and each budget it raises, by the rise. Lowered or dropped budgets
 * change nothing now: what an epoch holds is not refunded.
 */
export function addNowOf(services: ServiceRequest[], current: Subscription | null): ServiceRequest[] {
  if (!current) return [];
  const out: ServiceRequest[] = [];
  for (const s of services) {
    const b = current.budgets.find((x) => x.serviceId.toLowerCase() === s.serviceId.toLowerCase());
    const more = BigInt(s.value) - BigInt(b?.value ?? '0');
    if (more > 0n) out.push({ ...s, value: more.toString(), ...(b ? { maxPricePerUnit: b.maxPricePerUnit } : {}) });
  }
  return out;
}

const sourceName = (s: Source | SourceRequest): string => (s.kind === 'account' ? copy('source.account', { id: s.accountId }) : copy('source.wallet'));

export function ConfirmGate({ catalog, funding, confirming, busy, err, onConfirm, onCancel, current = null, topUps = null, endsAt = null }: {
  catalog: CatalogAnswer;
  funding: Funding | null;
  /** What Confirm sends, as Continue fixed it: a funding with its dry run and the plan it saves, or the plan alone. */
  confirming: Confirming;
  busy: boolean;
  err: unknown;
  /** Confirm, with what it sends: a plan change carries what it adds now, when the user chose so. */
  onConfirm: (confirming: Confirming) => void;
  onCancel: () => void;
  /** The running epoch's subscription, whose top-ups take the limit saved at once, and which a plan change may also add to. */
  current?: Subscription | null;
  /** Its automatic top-ups as the node reports them: what each budget held of its own, and what they added. */
  topUps?: PlanTopUps | null;
  endsAt?: number | null;
}): React.ReactElement {
  const [start, setStart] = useState<StartChoice>(confirming.kind === 'plan' && confirming.addNow ? 'now' : 'next');
  const service = (id: string) => catalog.services.find((s) => s.serviceId === id);
  const label = (id: string) => serviceName(service(id), modelName(id));
  const unitOf = (id: string) => (service(id)?.serviceClass === 'query' ? 'call' as const : 'token' as const);
  const { plan } = confirming;
  // A funding comes with the node's dry run of it; the plan alone has none.
  const preview = confirming.kind === 'fund' ? confirming.preview : null;
  const refusal = preview?.refusal ? refusalCopy(preview.refusal.code, preview.refusal.args) : null;
  const source = preview?.source.kind === 'account' ? copy('source.account', { id: preview.source.accountId }) : copy('source.wallet');
  const planSource = sourceName(plan.source);
  // The running epoch's subscription: what is added to it now, and its top-ups, are paid from the source that funded
  // it, at that source's discount, whichever source the plan pays its later epochs from.
  const runningSource = current ? sourceName(current.source) : null;
  const runningDiscountBps = current?.source.kind === 'account' ? current.source.discountBps : 0;
  // What a plan change could add now: each service at its value, less the running epoch's source's discount.
  const now = confirming.kind === 'plan' ? addNowOf(plan.services, current) : [];
  const nowCost = topUpCostMost(sumWei(now.map((s) => s.value)), 1, runningDiscountBps);
  const nowOffer = confirming.kind === 'plan' && current && runningSource && now.length > 0
    ? { cost: fmtTrac(nowCost), source: runningSource, left: relAt(endsAt ?? current.endsAt).replace(/^in /, '') }
    : null;
  const canConfirm = !busy && !refusal;
  // Automatic top-ups come with a plan that renews, up to its limit; 0 turns them off.
  const topUpLimit = plan.topUpLimit ?? DEFAULT_TOP_UP_LIMIT;
  const topsUp = plan.renew && topUpLimit > 0;
  // What an epoch costs, and the most its top-ups add, at the discount of the source that pays both: the dry run's, or,
  // for the plan alone, its account's as the node last read it (none read: the full value, the most it may cost).
  const planAccount = plan.source.kind === 'account' ? plan.source.accountId : null;
  const discountBps = preview ? preview.discountBps : (funding?.accounts.find((a) => a.accountId === planAccount)?.discountBps ?? 0);
  const value = preview ? BigInt(preview.value) : sumWei(plan.services.map((s) => s.value));
  const epochCost = preview ? BigInt(preview.cost) : topUpCostMost(value, 1, discountBps);
  // The running epoch's subscription takes the limit at once, its top-ups paid from the source that funded it.
  const nowKey = runningSource === planSource ? 'gate.topups.now' : 'gate.topups.now.source';
  // The most the limit lets it add from now, as the node caps it: its own budgets, and what this change adds now, if chosen.
  const runningMost = current ? runningTopUpCostMost(current, topUps, topUpLimit, start === 'now' && nowOffer ? now : []) : 0n;
  const confirm = () => {
    if (confirming.kind === 'plan' && start === 'now' && current && now.length > 0) {
      const addNow: AddNow = { epoch: current.epoch, services: now, cost: nowCost.toString() };
      onConfirm({ ...confirming, addNow });
      return;
    }
    onConfirm(confirming.kind === 'plan' ? { kind: 'plan', plan: confirming.plan, fromEpoch: confirming.fromEpoch } : confirming);
  };
  return (
    <Card className="mkt-gate" data-testid="mkt-confirm-gate">
      <h2 data-copy={preview ? 'gate.title' : 'gate.title.plan'}>{preview ? copy('gate.title', { n: preview.epoch }) : copy('gate.title.plan', { n: confirming.fromEpoch })}</h2>
      {preview && (
        <div className="mkt-wallet" data-testid="mkt-gate-source">
          <strong data-copy="gate.epoch">{copy('gate.epoch', { n: preview.epoch, source })}</strong><br />
          {funding && <span className="mkt-mono mkt-xs" data-copy="_data">{fmtHex(funding.buyerWallet.address)}</span>}{' '}
          {funding && <span className="mkt-muted mkt-xs" data-copy="gate.wallet">{copy('gate.wallet', { eth: funding.buyerWallet.ethEther })}</span>}
        </div>
      )}
      <div className="ds-table-scroll">
      <table className="data-table mkt-rows" data-testid="mkt-gate-lines">
        <thead><tr><th data-copy="history.col.service">{copy('history.col.service')}</th><th data-copy="gate.col.budget">{copy('gate.col.budget')}</th><th data-copy="gate.col.cap">{copy('gate.col.cap')}</th><th data-copy="history.col.seller">{copy('history.col.seller')}</th></tr></thead>
        <tbody>
          {plan.services.map((s) => (
            <tr key={s.serviceId}>
              <td data-copy="_data"><strong>{label(s.serviceId)}</strong></td>
              <td data-copy="gate.line.value">{copy('gate.line.value', { trac: fmtTrac(s.value) })}</td>
              <td className="mkt-muted" data-copy="gate.line.cap">{copy('gate.line.cap', { price: priceText(s.maxPricePerUnit, unitOf(s.serviceId)) })}</td>
              <td className="mkt-muted" data-copy={s.pinnedSeller !== undefined ? 'gate.line.pinned' : 'gate.line.any'}>
                {s.pinnedSeller !== undefined ? copy('gate.line.pinned', { seller: sellerName(s.pinnedSeller) }) : copy('gate.line.any')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {preview && (
        <>
          <div className="mkt-sec" data-testid="mkt-gate-total" data-copy="gate.total">
            {copy('gate.total', { value: fmtTrac(preview.value), cost: fmtTrac(preview.cost), usd: usdOf(preview.cost, catalog.fx.tracUsd) ?? '' })}
            {preview.discountBps > 0 && <span className="mkt-muted mkt-xs" data-copy="gate.discount"> {copy('gate.discount', { pct: preview.discountBps / 100 })}</span>}
          </div>
          <div className="mkt-sm" data-testid="mkt-gate-pool" data-copy="gate.pool">{copy('gate.pool', { cost: fmtTrac(preview.cost), n: preview.epoch, source })}</div>
        </>
      )}
      {confirming.kind === 'plan' && current && (
        <StartChoiceField value={nowOffer ? start : 'next'} onChange={setStart} running={current.epoch} next={confirming.fromEpoch} now={nowOffer} testId="mkt-gate-start" />
      )}
      {refusal && <div className="mkt-xs mkt-errline" data-copy={refusal.copyKey}>{refusal.message}</div>}
      <div className="mkt-muted mkt-xs" data-copy={plan.renew ? 'gate.renew' : 'gate.renew.off'}>{plan.renew ? copy('gate.renew', { n: plan.renewUntilEpoch ?? '—', from: confirming.fromEpoch }) : copy('gate.renew.off')}</div>
      <div className="mkt-muted mkt-xs" data-testid="mkt-gate-topups" data-copy={topsUp ? 'gate.topups' : 'gate.topups.off'}>
        {topsUp
          ? copy('gate.topups', { source: planSource, times: topUpLimit, max: fmtTrac(epochCost + topUpCostMost(value, topUpLimit, discountBps)), cost: fmtTrac(epochCost) })
          : copy('gate.topups.off')}
      </div>
      {topsUp && current && (
        <div className="mkt-muted mkt-xs" data-testid="mkt-gate-topups-now" data-copy={nowKey}>
          {copy(nowKey, { n: current.epoch, source: runningSource ?? '' })}{' '}
          <span data-copy="gate.topups.now.most">{copy('gate.topups.now.most', { n: current.epoch, trac: fmtTrac(runningMost) })}</span>
        </div>
      )}
      <p className="mkt-muted mkt-xs" data-copy={topsUp ? 'gate.note.topups' : 'gate.note'}>{copy(topsUp ? 'gate.note.topups' : 'gate.note')}</p>
      {err ? <ErrorCard err={err} onRetry={confirm} /> : null}
      <div className="mkt-fork mkt-gate-actions">
        <button type="button" className="ds-btn" data-copy="gate.cancel" data-testid="mkt-gate-cancel" onClick={onCancel} disabled={busy}>{copy('gate.cancel')}</button>
        <button type="button" className="ds-btn ds-primary" data-testid="mkt-gate-confirm" data-copy={preview ? 'gate.confirm' : 'gate.confirm.plan'} onClick={confirm} disabled={!canConfirm}>
          {busy ? copy('state.working') : preview ? copy('gate.confirm', { cost: fmtTrac(preview.cost) }) : start === 'now' && nowOffer ? copy('gate.confirm.plan.now', { cost: nowOffer.cost }) : copy('gate.confirm.plan')}
        </button>
      </div>
    </Card>
  );
}
