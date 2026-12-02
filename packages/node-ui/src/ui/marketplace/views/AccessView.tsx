// Access: the keys that let agents and apps call the services in the plan.
// One key per agent, written by the node into that agent's settings, with a
// budget that renews with the plan; each agent's row says whether its key
// will last as long as the plan, and fixes it when it will not. Then the keys
// for apps and scripts, whose secret is shown once. Every row has its status,
// why, and the action that changes it; revoking says what it stops first.
// Keys are the node admin's alone.
import React, { useMemo, useState } from 'react';
import { copy } from '../copy.generated.js';
import { isMarketplaceAbsent, isMarketplaceOff, marketplaceApi, needsNodeAdmin } from '../api/client.js';
import { pendingApi } from '../api/pending-client.js';
import type { Key, MadeKey } from '../api/types.js';
import type { KeyAgent } from '../api/pending-types.js';
import { pctOf } from '../amounts.js';
import { AdminCard, ErrorCard, MarketplacePage, OffCard, useLoad } from '../shared.js';
import { KeyOnce } from '../purchase/KeyStep.js';
import { serviceName } from './browse/bits.js';
import { AgentRow, AppKeyRow, reservedOf } from './access/KeyRows.js';
import { MintForm } from './access/MintForm.js';

export function AccessView(): React.ReactElement {
  const keys = useLoad(() => marketplaceApi.keys());
  const cat = useLoad(() => marketplaceApi.catalog());
  const subs = useLoad(() => marketplaceApi.subscriptions());
  const activity = useLoad(() => marketplaceApi.activity());
  const plan = useLoad(() => marketplaceApi.plan());
  const agents = useLoad(() => pendingApi.agents());
  const [made, setMade] = useState<MadeKey | null>(null);
  const [written, setWritten] = useState<KeyAgent | null>(null);
  const [revokeErr, setRevokeErr] = useState<{ keyId: string; err: unknown } | null>(null);
  const [renewErr, setRenewErr] = useState<{ keyId: string; err: unknown } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState<{ agentId: string } | null>(null);

  const label = (id: string) => serviceName(cat.data?.services.find((s) => s.serviceId === id), id);
  const epoch = cat.data?.epoch ?? null;
  const funded = (subs.data?.subscriptions.find((s) => s.epoch === epoch)?.budgets ?? []).map((b) => b.serviceId);
  const mixByKey = useMemo(() => {
    const out: Record<string, Record<string, bigint>> = {};
    for (const c of activity.data?.calls ?? []) {
      out[c.keyId] = out[c.keyId] ?? {};
      out[c.keyId][c.serviceId] = (out[c.keyId][c.serviceId] ?? 0n) + BigInt(c.value);
    }
    return out;
  }, [activity.data]);
  const mixOf = (keyId: string) => {
    const mix = mixByKey[keyId] ?? {};
    const total = Object.values(mix).reduce((s, v) => s + v, 0n);
    const top = Object.entries(mix).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))[0];
    return top ? { top: label(top[0]), other: total > 0n ? Math.round(100 - pctOf(top[1], total)) : 0 } : null;
  };

  const revoke = (keyId: string) => {
    if (busy) return;
    setBusy(keyId); setRevokeErr(null);
    marketplaceApi.revokeKey(keyId).then(() => keys.reload()).catch((err: unknown) => setRevokeErr({ keyId, err })).finally(() => setBusy(null));
  };
  const renew = (keyId: string) => {
    if (busy) return;
    setBusy(`renew-${keyId}`); setRenewErr(null);
    pendingApi.renewKey(keyId, true).then(() => keys.reload()).catch((err: unknown) => setRenewErr({ keyId, err })).finally(() => setBusy(null));
  };
  const onMade = (k: MadeKey, agent: KeyAgent | null) => {
    setForm(null);
    if (agent) { setWritten(agent); setMade(null); } else { setMade(k); setWritten(null); }
    keys.reload();
  };

  if (isMarketplaceOff(keys.err)) return <MarketplacePage page="access" state="off"><OffCard /></MarketplacePage>;
  if (isMarketplaceAbsent(keys.err)) return <MarketplacePage page="access" state="absent"><OffCard absent /></MarketplacePage>;
  if (needsNodeAdmin(keys.err)) return <MarketplacePage page="access" state="admin"><AdminCard what="admin.access" /></MarketplacePage>;
  if (keys.err && !keys.data) {
    return (
      <MarketplacePage page="access" state="error" clock="clock.note.access">
        <div className="ds-card mkt-card"><div data-copy="empty.error">{copy('empty.error')}</div><ErrorCard err={keys.err} onRetry={keys.reload} /></div>
      </MarketplacePage>
    );
  }
  if (!keys.data) return <MarketplacePage page="access" state="loading" clock="clock.note.access"><div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div></MarketplacePage>;

  const agentList = agents.data?.agents ?? [];
  const agentIds = new Set(agentList.map((a) => a.id));
  // An agent's key is its newest one that is not revoked, or its newest one.
  const keyOf = (a: KeyAgent): Key | null => {
    const mine = keys.data!.keys.filter((k) => k.agent?.id === a.id);
    return mine.find((k) => !k.revoked) ?? mine[0] ?? null;
  };
  const shownForAgents = new Set(agentList.map(keyOf).filter((k): k is Key => !!k).map((k) => k.keyId));
  const appKeys = keys.data.keys.filter((k) => !shownForAgents.has(k.keyId) && !(k.agent && agentIds.has(k.agent.id) && k.revoked));
  const rowProps = { busy, revokeErr, onRevoke: revoke };

  return (
    <MarketplacePage page="access" state="ok" clock="clock.note.access">
      {form && (
        <MintForm agents={agentList} funded={funded} label={label} fx={cat.data?.fx ?? null} agentId={form.agentId}
          onMade={onMade} onCancel={() => setForm(null)} />
      )}
      {made && <KeyOnce made={made} onDone={() => setMade(null)} />}
      {written && (
        <div className="mkt-yours" role="status" data-testid="mkt-key-written" data-copy="access.written">{copy('access.written', { agent: written.name })}</div>
      )}

      {agentList.length > 0 && (
        <div className="ds-card mkt-card" data-testid="mkt-agent-keys">
          <div className="mkt-cardhead">
            <h2 data-copy="access.agents">{copy('access.agents')}</h2>
          </div>
          <p className="mkt-muted mkt-xs" data-copy="access.agents.note">{copy('access.agents.note')}</p>
          {agentList.map((a) => (
            <AgentRow key={a.id} agent={a} k={keyOf(a)} mix={keyOf(a) ? mixOf(keyOf(a)!.keyId) : null} plan={plan.data ?? null} epoch={epoch ?? 0}
              onMake={() => setForm({ agentId: a.id })} onRenew={renew} renewErr={renewErr} {...rowProps} />
          ))}
        </div>
      )}

      <div className="ds-card mkt-card" data-testid="mkt-app-keys">
        <div className="mkt-cardhead">
          <h2 data-copy={agentList.length > 0 ? 'access.apps' : 'access.keys'}>{copy(agentList.length > 0 ? 'access.apps' : 'access.keys')}</h2>
          <button type="button" className="ds-btn" data-testid="mkt-mint-open" data-copy="access.mint" aria-expanded={!!form && form.agentId === ''} onClick={() => setForm((f) => (f && f.agentId === '' ? null : { agentId: '' }))}>{copy('access.mint')}</button>
        </div>
        {keys.err ? <ErrorCard err={keys.err} onRetry={keys.reload} /> : null}
        {funded.length === 0 && subs.data && <div className="mkt-muted mkt-xs" data-copy="access.nomodels">{copy('access.nomodels')}</div>}
        {appKeys.length === 0 && <div className="mkt-muted mkt-xs" data-copy="empty.keys">{copy('empty.keys')}</div>}
        {appKeys.map((k) => <AppKeyRow key={k.keyId} k={k} mix={mixOf(k.keyId)} onMake={() => setForm({ agentId: '' })} {...rowProps} />)}
        {keys.data.keys.some((k) => reservedOf(k) > 0n) && <p className="mkt-muted mkt-xs" data-testid="mkt-reserved-note" data-copy="access.reserved.note">{copy('access.reserved.note')}</p>}
        <p className="mkt-muted mkt-xs" data-copy="access.revoke">{copy('access.revoke')}</p>
      </div>
    </MarketplacePage>
  );
}
