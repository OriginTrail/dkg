// Making a key, for an agent or for an app or script: its secret is shown
// once, to paste into the agent's or the app's settings. On a node that takes
// it (PENDING_FIELDS), a key's budget can renew with the plan, each epoch the
// plan pays for, so an agent is not refused in an epoch that is paid, and the
// node keeps the agent a key is for. On any other node a key has one budget
// for its whole life and is listed with the apps, and the form says so.
import React, { useState } from 'react';
import { Card } from '../../../components/ds/Card.js';
import { copy } from '../../copy.generated.js';
import { marketplaceApi, nodeTakes } from '../../api/client.js';
import type { Fx, KeyAgent, KeyRequest, MadeKey } from '../../api/types.js';
import { usdOf, weiOfTrac } from '../../amounts.js';
import { ErrorCard } from '../../shared.js';

type Expiry = 'never' | '7' | '30' | '90';
const DAY = 86_400;

export function MintForm({ agents, funded, label: labelOf, fx, agentId: startAgent, onMade, onCancel }: {
  agents: KeyAgent[];
  /** The services this epoch's subscription funds, to scope a key to. */
  funded: string[];
  label: (serviceId: string) => string;
  fx: Fx | null;
  /** The agent the form opens for, from its row. */
  agentId: string;
  onMade: (made: MadeKey, agent: KeyAgent | null) => void;
  onCancel: () => void;
}): React.ReactElement {
  const renewable = nodeTakes('keyRenewal');
  const keepsAgent = nodeTakes('keyAgent');
  const [agentId, setAgentId] = useState(startAgent);
  const agent = agents.find((a) => a.id === agentId) ?? null;
  const [label, setLabel] = useState(agent ? agent.name : 'my-agent');
  const [renews, setRenews] = useState(!!agent && renewable);
  const [budget, setBudget] = useState('1');
  const [expiry, setExpiry] = useState<Expiry>('never');
  const [allServices, setAllServices] = useState(true);
  const [services, setServices] = useState<string[]>([]);
  const [rps, setRps] = useState('5');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  const wei = weiOfTrac(budget);
  const rpsNum = Number(rps);
  const blockedKey = !label.trim() ? 'access.error.label' : !wei ? 'access.error.budget'
    : !(Number.isInteger(rpsNum) && rpsNum >= 1 && rpsNum <= 1_000) ? 'access.error.rps' : !allServices && services.length === 0 ? 'access.error.models' : null;

  const pickAgent = (id: string) => {
    const next = agents.find((a) => a.id === id) ?? null;
    if (next && (label === (agent?.name ?? 'my-agent') || !label.trim())) setLabel(next.name);
    setAgentId(id);
    setRenews(!!next && renewable);
  };
  const mint = () => {
    if (blockedKey || busy) return;
    setBusy(true); setErr(null);
    const request: KeyRequest = {
      label: label.trim(), budget: wei!.toString(), services: allServices ? null : services, rps: rpsNum,
      expiresAt: expiry === 'never' ? null : Math.floor(Date.now() / 1000) + Number(expiry) * DAY,
      // Only what the plain request lacks is added, and only where the node takes it: a key is what the node makes.
      ...(agent && keepsAgent ? { agentId: agent.id } : {}), ...(renews && renewable ? { renewsWithPlan: true } : {}),
    };
    marketplaceApi.makeKey(request).then((k) => onMade(k, agent)).catch(setErr).finally(() => setBusy(false));
  };

  return (
    <Card className="mkt-form" data-testid="mkt-mint-form">
      <h2 data-copy="key.mint.title">{copy('key.mint.title')}</h2>
      {agents.length > 0 && (
        <label className="mkt-field"><span data-copy="access.for">{copy('access.for')}</span>
          <select className="ds-input mkt-input" data-testid="mkt-mint-agent" value={agentId} onChange={(e) => pickAgent(e.target.value)}>
            <option value="">{copy('access.for.app')}</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{copy('access.for.agent', { agent: a.name })}</option>)}
          </select></label>
      )}
      <label className="mkt-field"><span data-copy="access.label">{copy('access.label')}</span><input className="ds-input mkt-input" data-testid="mkt-mint-label" value={label} onChange={(e) => setLabel(e.target.value)} /></label>
      <label className="mkt-field"><span data-copy={renews ? 'access.budget.epoch' : 'access.budget'}>{copy(renews ? 'access.budget.epoch' : 'access.budget')}</span>
        <span className="mkt-fork"><input className="ds-input mkt-input mkt-input--short" data-testid="mkt-mint-budget" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />{' '}<span data-copy="composer.budget.trac">{copy('composer.budget.trac')}</span>
          {' '}<span className="mkt-muted mkt-xs" data-copy="catalog.fx.reference.short">{wei && fx?.tracUsd != null ? `${usdOf(wei, fx.tracUsd)} at the ${copy('catalog.fx.reference.short')}` : ''}</span></span></label>
      <label className="mkt-check" data-testid="mkt-mint-renews-row">
        <input type="checkbox" checked={renews} disabled={!renewable} onChange={(e) => setRenews(e.target.checked)} data-testid="mkt-mint-renews" />
        <span data-copy="access.renews">{copy('access.renews')}</span>
      </label>
      {!renewable && <p className="mkt-muted mkt-xs" data-testid="mkt-mint-renews-newer" data-copy="access.renews.newer">{copy('access.renews.newer')}</p>}
      <label className="mkt-field"><span data-copy="access.expiry">{copy('access.expiry')}</span>
        <select className="ds-input mkt-input" data-testid="mkt-mint-expiry" value={expiry} onChange={(e) => setExpiry(e.target.value as Expiry)}>
          <option value="never">{copy('access.expiry.never')}</option>
          <option value="7">{copy('access.expiry.days', { n: 7 })}</option>
          <option value="30">{copy('access.expiry.days', { n: 30 })}</option>
          <option value="90">{copy('access.expiry.days', { n: 90 })}</option>
        </select></label>
      <fieldset className="mkt-checks" data-testid="mkt-mint-models">
        <legend data-copy="access.models">{copy('access.models')}</legend>
        <label className="mkt-check"><input type="checkbox" checked={allServices} onChange={(e) => setAllServices(e.target.checked)} data-testid="mkt-mint-all" />{' '}<span data-copy="access.models.all">{copy('access.models.all')}</span></label>
        {!allServices && funded.length === 0 && <span className="mkt-muted mkt-xs" data-copy="access.models.none">{copy('access.models.none')}</span>}
        {!allServices && funded.map((id) => (
          <label key={id} className="mkt-check"><input type="checkbox" checked={services.includes(id)} data-testid={`mkt-mint-service-${id}`}
            onChange={(e) => setServices((m) => (e.target.checked ? [...m, id] : m.filter((x) => x !== id)))} />{' '}<span data-copy="_data">{labelOf(id)}</span></label>
        ))}
      </fieldset>
      <label className="mkt-field"><span data-copy="access.rps">{copy('access.rps')}</span><input className="ds-input mkt-input" data-testid="mkt-mint-rps" inputMode="numeric" value={rps} onChange={(e) => setRps(e.target.value)} /></label>
      <p className="mkt-muted mkt-xs" data-copy={agent ? 'access.mint.agent.note' : 'access.mint.app.note'}>{copy(agent ? 'access.mint.agent.note' : 'access.mint.app.note', { agent: agent?.name ?? '' })}</p>
      {agent && !keepsAgent && <p className="mkt-muted mkt-xs" data-testid="mkt-mint-agent-newer" data-copy="access.agent.newer">{copy('access.agent.newer', { agent: agent.name })}</p>}
      {err ? <ErrorCard err={err} onRetry={mint}><span data-copy="access.error.mint" className="mkt-muted mkt-xs">{copy('access.error.mint')}</span></ErrorCard> : null}
      <div className="mkt-fork mkt-gate-actions">
        {blockedKey && <span className="mkt-muted mkt-xs" data-copy={blockedKey}>{copy(blockedKey)}</span>}
        <button type="button" className="ds-btn" data-copy="ctl.cancel" onClick={onCancel}>{copy('ctl.cancel')}</button>
        <button type="button" className="ds-btn ds-primary" data-testid="mkt-mint" data-copy={agent ? 'access.mint.agent' : 'access.mint.cta'} onClick={mint} disabled={!!blockedKey || busy} title={blockedKey ? copy(blockedKey) : undefined}>
          {busy ? copy('state.working') : agent ? copy('access.mint.agent', { agent: agent.name }) : copy('access.mint.cta')}
        </button>
      </div>
    </Card>
  );
}
