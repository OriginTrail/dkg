// What this node will pay next: every payment the renewal job will make, the
// epoch after which it stops, and the plan's own changes (stop renewing,
// extend, change), each from the next epoch on. Nothing here pays for the
// running epoch.
import React, { useState } from 'react';
import { Card } from '../../../components/ds/Card.js';
import { Badge } from '../../../components/ds/Badge.js';
import { copy, type CopyKey } from '../../copy.generated.js';
import { pendingApi } from '../../api/pending-client.js';
import type { PaySchedule, PayStep } from '../../api/pending-types.js';
import type { CatalogAnswer, Plan, PlanRequest, Subscription } from '../../api/types.js';
import { fmtTrac } from '../../amounts.js';
import { topUpCostMost } from '../../purchase/model.js';
import { ErrorCard, refusalCopy, refusalKey, relAt } from '../../shared.js';
import { DestructiveAction } from '../../parts/Confirm.js';

/** A plan as a request: the same terms, to send back with one change. */
export function requestOf(plan: Plan): PlanRequest {
  return {
    services: plan.services.map((s) => ({ serviceId: s.serviceId, serviceClass: s.serviceClass, value: s.value, maxPricePerUnit: s.maxPricePerUnit, ...(s.pinnedSeller !== undefined ? { pinnedSeller: s.pinnedSeller } : {}) })),
    source: plan.source.kind === 'account' ? { kind: 'account', accountId: plan.source.accountId } : { kind: 'wallet' },
    renew: plan.renew, ...(plan.renewUntilEpoch !== undefined ? { renewUntilEpoch: plan.renewUntilEpoch } : {}),
    ...(plan.topUpLimit !== undefined ? { topUpLimit: plan.topUpLimit } : {}),
  };
}

const sourceName = (s: { kind: string; accountId?: string } | undefined) => (s?.kind === 'account' ? copy('source.account', { id: s.accountId ?? '' }) : copy('source.wallet'));

function when(step: PayStep, epoch: number): string {
  if (step.toEpoch === null) return copy('next.when.after', { n: step.fromEpoch - 1 });
  if (step.fromEpoch === step.toEpoch) return step.fromEpoch === epoch + 1 ? relAt(step.at) : copy('next.when.one', { n: step.fromEpoch });
  return copy('next.when.run', { from: step.fromEpoch, to: step.toEpoch });
}

export function PayNext({ catalog, next, plan, planUnknown, schedule, scheduleErr, onChange, onFundNext, onSaved }: {
  catalog: CatalogAnswer;
  next: Subscription | null;
  plan: Plan | null;
  planUnknown: boolean;
  schedule: PaySchedule | null;
  scheduleErr: unknown;
  /** A plan change and a funding of the next epoch, each passed only where it may be offered. */
  onChange?: () => void;
  onFundNext?: () => void;
  onSaved: () => void;
}): React.ReactElement {
  const n = catalog.epoch + 1;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [extendTo, setExtendTo] = useState('');
  const [saved, setSaved] = useState<{ key: CopyKey; vars: Record<string, string | number> } | null>(null);
  const planKey = planUnknown ? 'plan.unknown' : plan?.renew ? 'plan.renews' : plan ? 'plan.once' : 'plan.none';
  // The plan's automatic top-ups while it renews, from a node that says their limit: the most they add to each epoch's
  // cost is that many times it, paid from the epoch's own source at its discount.
  const topUpLimit = planKey === 'plan.renews' && plan?.topUpLimit !== undefined && plan.topUpLimit > 0 ? plan.topUpLimit : null;
  const scheduledKey = topUpLimit === null ? 'next.scheduled.body' : 'next.scheduled.body.topups';
  const renewalRefusal = plan?.next?.refusal ? refusalCopy(plan.next.refusal, plan.next.refusalArgs) : null;
  const change = (req: PlanRequest, done: { key: CopyKey; vars: Record<string, string | number> }) => {
    if (busy) return;
    setBusy(true); setErr(null); setSaved(null);
    pendingApi.changePlan({ plan: req, fromEpoch: n }).then(() => { setSaved(done); setExtendTo(''); onSaved(); }).catch(setErr).finally(() => setBusy(false));
  };
  const last = plan?.renew ? plan.renewUntilEpoch ?? n : next ? n : catalog.epoch;
  const ext = Number(extendTo);
  const extOk = Number.isInteger(ext) && ext > last;
  const badge = (s: PayStep) => (s.state === 'paid' ? <Badge tone="success" data-copy="next.state.paid">{copy('next.state.paid')}</Badge>
    : s.state === 'scheduled' ? <Badge tone="neutral" data-copy="next.state.scheduled">{copy('next.state.scheduled')}</Badge>
      : s.state === 'refused' ? <Badge tone="danger" data-copy="next.state.refused">{copy('next.state.refused')}</Badge> : null);
  return (
    <Card data-testid="mkt-next-epoch" data-funded={!!next}>
      <div className="mkt-cardhead">
        <h2 data-copy="next.title.pay">{copy('next.title.pay')}</h2>
        <span className="mkt-fork">
          {plan?.renew && !planUnknown && (
            <DestructiveAction tone="secondary" testId="mkt-stop-renewing" label="next.stop" confirm="next.stop.yes" consequence="next.stop.consequence" busy={busy}
              vars={{ n: next ? n : catalog.epoch }} onConfirm={() => change({ ...requestOf(plan), renew: false }, { key: 'next.stopped', vars: { n: next ? n : catalog.epoch } })} />
          )}
          {onChange && <button type="button" className="ds-btn" data-testid="mkt-change-plan" data-copy="next.change" onClick={onChange}>{copy('next.change')}</button>}
        </span>
      </div>
      {schedule && schedule.steps.length > 0 ? (
        <div className="mkt-paylist" data-testid="mkt-pay-steps">
          {schedule.steps.map((s, i) => (
            // One epoch can have two refused steps, what is added to it and the renewal: the place tells them apart.
            <div key={`${s.fromEpoch}-${s.state}-${i}`} className="mkt-payrow" data-state={s.state}>
              <span className="mkt-figure mkt-muted" data-copy="_data">{when(s, catalog.epoch)}</span>
              <span className="mkt-payrow-main">
                {s.state === 'paid' && <><strong data-copy="next.paid">{copy('next.paid', { n: s.fromEpoch })}</strong><span className="mkt-muted mkt-xs" data-copy="next.paid.body">{copy('next.paid.body', { trac: fmtTrac(s.each ?? '0'), n: s.budgets ?? 0, source: sourceName(s.source) })}</span></>}
                {s.state === 'scheduled' && <><strong data-copy="next.scheduled">{copy('next.scheduled')}</strong><span className="mkt-muted mkt-xs" data-copy={scheduledKey}>{copy(scheduledKey, { each: fmtTrac(s.each ?? '0'), total: fmtTrac(s.total ?? '0'), topups: fmtTrac(topUpCostMost(BigInt(s.total ?? '0'), topUpLimit ?? 0)), source: sourceName(s.source), holds: fmtTrac(schedule.sourceHolds?.trac ?? '0') })}</span></>}
                {s.state === 'refused' && <><strong data-copy="next.refused">{copy('next.refused', { n: s.fromEpoch })}</strong><span className="mkt-errline mkt-xs" data-copy={refusalKey(s.refusal)}>{copy(refusalKey(s.refusal))}</span></>}
                {s.state === 'none' && <><strong data-copy="next.none.title">{copy('next.none.title')}</strong><span className="mkt-muted mkt-xs" data-copy="next.none.body">{copy('next.none.body')}</span></>}
              </span>
              <span className="mkt-payrow-end">
                {badge(s)}
                {s.state === 'none' && plan && !planUnknown && (
                  <span className="mkt-fork">
                    <input className="ds-input ds-sm mkt-input mkt-input--short" inputMode="numeric" value={extendTo} placeholder={String(last + 5)} aria-label={copy('next.extend.until')} data-testid="mkt-extend-until" onChange={(e) => setExtendTo(e.target.value)} />
                    <button type="button" className="ds-btn ds-sm" data-testid="mkt-extend" data-copy="next.extend" disabled={!extOk || busy}
                      onClick={() => change({ ...requestOf(plan), renew: true, renewUntilEpoch: ext }, { key: 'next.extended', vars: { n: ext, from: n } })}>{copy('next.extend')}</button>
                  </span>
                )}
              </span>
            </div>
          ))}
        </div>
      ) : next ? (
        <p className="mkt-sec mkt-sm" data-copy="next.funded.body">{copy('next.funded.body', { value: fmtTrac(next.value), cost: fmtTrac(next.cost), n: next.budgets.length, source: sourceName(next.source), t: relAt(next.startsAt) })}</p>
      ) : null}
      {scheduleErr && !schedule ? <div className="mkt-muted mkt-xs" data-copy="next.schedule.unread">{copy('next.schedule.unread')}</div> : null}
      {!next && (
        <div className="mkt-fork">
          <span className="mkt-sec mkt-sm" data-copy="next.none">{copy('next.none', { n })}</span>
          {onFundNext && <button type="button" className="ds-btn ds-primary" data-testid="mkt-fund-next" data-copy="next.fund" onClick={onFundNext}>{copy('next.fund', { n })}</button>}
        </div>
      )}
      {renewalRefusal && <div className="mkt-xs mkt-errline" data-testid="mkt-renewal-refusal" data-copy={renewalRefusal.copyKey}>{copy('next.refusal', { reason: renewalRefusal.message })}</div>}
      <div className="mkt-muted mkt-xs" data-copy={planKey}>
        {plan && planKey === 'plan.renews' ? copy('plan.renews', { n: plan.renewUntilEpoch ?? '—', source: sourceName(plan.source) }) : copy(planKey)}
      </div>
      {topUpLimit !== null && <div className="mkt-muted mkt-xs" data-testid="mkt-plan-topups" data-copy="plan.topups">{copy('plan.topups', { times: topUpLimit })}</div>}
      {saved && <div className="mkt-yours" role="status" data-testid="mkt-plan-changed" data-copy={saved.key}>{copy(saved.key, saved.vars)}</div>}
      {err ? <ErrorCard err={err} /> : null}
    </Card>
  );
}
