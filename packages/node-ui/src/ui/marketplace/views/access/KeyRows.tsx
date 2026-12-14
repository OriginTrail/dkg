// A key's row: its status, why it is in that state, and what fixes it. An
// agent's row says whether its key's budget renews with the plan: a key made
// for one epoch while the plan renews for more leaves the agent refused once
// that budget is spent, in epochs that are paid. Revoking says what it stops
// before the click that does it.
import React, { useState } from 'react';
import { Plus } from 'lucide-react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy } from '../../copy.generated.js';
import type { Key, KeyAgent, Plan } from '../../api/types.js';
import { fmtTrac, pctOf } from '../../amounts.js';
import { ErrorCard, relAt } from '../../shared.js';
import { ItemRow, type ItemTone as Tone } from '../../../components/ds/ItemRow.js';
import { AskButton, AskConsequence, type Ask } from '../../parts/Confirm.js';

/** What a key holds for calls not yet settled; a node from before reserved values answers without one. */
export const reservedOf = (k: Key): bigint => BigInt(k.reserved ?? '0');
const leftOf = (k: Key): bigint => BigInt(k.budget) - BigInt(k.spent) - reservedOf(k);

export interface KeyRowProps {
  k: Key;
  /** Which service its calls mostly went to, and the share of the rest. */
  mix: { top: string; other: number } | null;
  busy: string | null;
  revokeErr: { keyId: string; err: unknown } | null;
  onRevoke: (keyId: string) => void;
}

/** Spent, reserved and left; the services it may call, its rate, expiry and last use. */
function KeyLines({ k, mix }: Pick<KeyRowProps, 'k' | 'mix'>): React.ReactElement {
  const reserved = reservedOf(k);
  const left = leftOf(k);
  const spentKey = reserved > 0n ? 'access.spent.reserved' : 'access.spent';
  const scopes = [
    k.services ? copy('access.scope.models', { n: k.services.length }) : copy('access.models.all'),
    copy('access.scope.rps', { n: k.rps }),
    k.expiresAt ? copy('access.expires', { t: relAt(k.expiresAt) }) : copy('access.expires.never'),
    k.lastUsedAt ? copy('access.used', { t: relAt(k.lastUsedAt) }) : copy('access.used.never'),
  ].join(', ');
  return (
    <>
      <div className="mkt-muted mkt-xs" data-copy={spentKey}>
        {copy(spentKey, { spent: fmtTrac(k.spent), reserved: fmtTrac(reserved), budget: fmtTrac(k.budget), left: fmtTrac(left > 0n ? left : 0n) })}
        {mix ? `, ${copy('access.mix.mostly', { top: mix.top })}${mix.other > 0 ? `, ${copy('access.mix.other', { pct: mix.other })}` : ''}` : ''}
      </div>
      <div className="mkt-muted mkt-xs" data-copy="access.scopes">{scopes}</div>
    </>
  );
}

const STATE_KEY = { active: 'access.state.active', expired: 'access.state.expired', spent: 'access.state.spent' } as const;

const capBadge = (k: Key) => <Badge tone="neutral" data-copy="access.cap">{copy('access.cap', { pct: Math.round(pctOf(BigInt(k.spent) + reservedOf(k), k.budget)) })}</Badge>;

/** A key's state: revoked, expired, spent, or active. */
function stateOf(k: Key, nowS: number): 'revoked' | 'expired' | 'spent' | 'active' {
  if (k.revoked) return 'revoked';
  if (k.expiresAt != null && k.expiresAt <= nowS) return 'expired';
  if (leftOf(k) <= 0n) return 'spent';
  return 'active';
}

/** Revoking a key: the row asks first, and shows the consequence under itself. */
const revokeAsk = (k: Key, agent: KeyAgent | null, onRevoke: (keyId: string) => void): Ask => ({
  testId: `mkt-revoke-${k.keyId}`, label: 'access.revoke.btn', confirm: 'access.revoke.yes',
  consequence: agent ? 'access.revoke.consequence.agent' : 'access.revoke.consequence', vars: { label: k.label, agent: agent?.name ?? '' }, run: () => onRevoke(k.keyId),
});

/** A key for an app or a script: its secret was shown once when it was made. */
export function AppKeyRow({ k, mix, busy, revokeErr, onRevoke, onMake }: KeyRowProps & { onMake: () => void }): React.ReactElement {
  const [asking, setAsking] = useState(false);
  const revoke = revokeAsk(k, null, onRevoke);
  const state = stateOf(k, Math.floor(Date.now() / 1000));
  const tone: Tone = state === 'active' ? 'success' : state === 'revoked' ? 'neutral' : 'danger';
  return (
    <div className={`mkt-keyrow${k.revoked ? ' revoked' : ''}`} data-testid={`mkt-key-${k.keyId}`} data-revoked={k.revoked} data-state={state}>
      <ItemRow tone={tone} state={state}
        title={<><strong data-copy="_data">{k.label}</strong> <span className="mkt-mono mkt-muted mkt-xs" data-copy="_data">{k.keyId}…</span></>}
        status={state === 'revoked' ? <Badge tone="neutral" data-copy="key.revoked">{copy('key.revoked')}</Badge> : <>{capBadge(k)}<Badge tone={tone === 'success' ? 'success' : 'danger'} data-copy={STATE_KEY[state]}>{copy(STATE_KEY[state])}</Badge></>}
        reason={state === 'expired' ? copy('access.reason.expired') : state === 'spent' ? copy('access.reason.spent') : undefined}
        actions={state === 'revoked' ? undefined : (
          <>
            {(state === 'expired' || state === 'spent') && <button type="button" className="ds-btn" data-testid={`mkt-key-remake-${k.keyId}`} data-copy="access.fix.remake" onClick={onMake}>{copy('access.fix.remake')}</button>}
            {asking ? null : <AskButton ask={revoke} busy={busy === k.keyId} onAsk={() => setAsking(true)} />}
          </>
        )}
        below={asking && !k.revoked ? <AskConsequence ask={revoke} onDone={() => setAsking(false)} /> : undefined}>
        <KeyLines k={k} mix={mix} />
        {revokeErr?.keyId === k.keyId ? <ErrorCard err={revokeErr.err} onRetry={() => onRevoke(k.keyId)}><span className="mkt-muted mkt-xs" data-copy="access.error.revoke">{copy('access.error.revoke')}</span></ErrorCard> : null}
      </ItemRow>
    </div>
  );
}

/** An agent: its key, or none yet, and whether that key's budget renews with the plan. */
export function AgentRow({ agent, k, mix, plan, epoch, busy, revokeErr, onRevoke, onMake, onRenew, renewErr }: Omit<KeyRowProps, 'k'> & {
  agent: KeyAgent;
  k: Key | null;
  plan: Plan | null;
  epoch: number;
  onMake: () => void;
  onRenew: (keyId: string) => void;
  renewErr: { keyId: string; err: unknown } | null;
}): React.ReactElement {
  const [asking, setAsking] = useState(false);
  const title = <strong data-copy="_data">{agent.name}</strong>;
  if (!k) {
    return (
      <ItemRow tone="neutral" state="none" testId={`mkt-agent-${agent.id}`} title={title}
        status={<Badge tone="neutral" data-copy="access.agent.nokey">{copy('access.agent.nokey')}</Badge>}
        reason={copy('access.agent.nokey.reason', { agent: agent.name })}
        actions={<button type="button" className="ds-btn" data-testid={`mkt-agent-make-${agent.id}`} data-copy="access.agent.make" onClick={onMake}><Plus size={14} aria-hidden="true" />{copy('access.agent.make')}</button>} />
    );
  }
  const state = stateOf(k, Math.floor(Date.now() / 1000));
  const planRenews = !!plan?.renew;
  const until = plan?.renewUntilEpoch ?? null;
  const stuck = state === 'active' && !k.renewsWithPlan && planRenews;
  const tone: Tone = state === 'revoked' ? 'neutral' : state !== 'active' ? 'danger' : stuck ? 'warning' : 'success';
  const reason = state === 'expired' ? copy('access.reason.expired')
    : state === 'spent' ? copy(planRenews ? 'access.agent.spent.paid' : 'access.reason.spent', { agent: agent.name })
      : stuck ? copy(until ? 'access.agent.stuck' : 'access.agent.stuck.open', { agent: agent.name, budget: fmtTrac(k.budget), n: epoch, until: until ?? '' })
        : k.renewsWithPlan ? copy(until ? 'access.agent.renews' : 'access.agent.renews.open', { until: until ?? '' })
          : copy('access.agent.once', { n: epoch });
  return (
    <div className={`mkt-keyrow${k.revoked ? ' revoked' : ''}`} data-testid={`mkt-key-${k.keyId}`} data-revoked={k.revoked} data-state={stuck ? 'not-renewing' : state}>
      <ItemRow tone={tone} state={stuck ? 'not-renewing' : state} testId={`mkt-agent-${agent.id}`}
        title={<>{title} <span className="mkt-muted mkt-xs" data-copy="_data">{k.label}</span> <span className="mkt-mono mkt-muted mkt-xs" data-copy="_data">{k.keyId}…</span></>}
        status={<>{capBadge(k)}{k.revoked
          ? <Badge tone="neutral" data-copy="key.revoked">{copy('key.revoked')}</Badge>
          : <Badge tone={k.renewsWithPlan ? 'success' : 'warning'} data-copy={k.renewsWithPlan ? 'access.renews.on' : 'access.renews.off'}>{copy(k.renewsWithPlan ? 'access.renews.on' : 'access.renews.off')}</Badge>}</>}
        reason={k.revoked ? undefined : reason}
        actions={k.revoked ? (
          <button type="button" className="ds-btn" data-testid={`mkt-agent-make-${agent.id}`} data-copy="access.agent.make" onClick={onMake}><Plus size={14} aria-hidden="true" />{copy('access.agent.make')}</button>
        ) : (
          <>
            {!k.renewsWithPlan && (
              <button type="button" className="ds-btn" data-testid={`mkt-renew-${k.keyId}`} data-copy="access.fix.renew"
                disabled={busy === `renew-${k.keyId}`} onClick={() => onRenew(k.keyId)}>{busy === `renew-${k.keyId}` ? copy('state.working') : copy('access.fix.renew')}</button>
            )}
            {asking ? null : <AskButton ask={revokeAsk(k, agent, onRevoke)} busy={busy === k.keyId} onAsk={() => setAsking(true)} />}
          </>
        )}
        below={asking && !k.revoked ? <AskConsequence ask={revokeAsk(k, agent, onRevoke)} onDone={() => setAsking(false)} /> : undefined}>
        <KeyLines k={k} mix={mix} />
        {revokeErr?.keyId === k.keyId ? <ErrorCard err={revokeErr.err} onRetry={() => onRevoke(k.keyId)}><span className="mkt-muted mkt-xs" data-copy="access.error.revoke">{copy('access.error.revoke')}</span></ErrorCard> : null}
        {renewErr?.keyId === k.keyId ? <ErrorCard err={renewErr.err} onRetry={() => onRenew(k.keyId)} /> : null}
      </ItemRow>
    </div>
  );
}
