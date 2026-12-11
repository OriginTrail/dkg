// What a node needs before it can sell, each with the node's real state and
// the action for an open one: a Core node, stake at the minimum, a place in
// the sharding table, admission to the Marketplace graph, gas to land
// receipts and TRAC to publish offers (both from the operational wallets,
// each send from one that has what it needs), and a first service. The proof
// stands apart: a node lists without it, and needs it only to land receipts.
import React, { useState } from 'react';
import { Card } from '../../../components/ds/Card.js';
import { ChevronDown, ChevronRight, Plus, RefreshCw } from 'lucide-react';
import { copy, type CopyKey } from '../../copy.generated.js';
import type { Readiness } from '../../api/pending-types.js';
import { fmtTrac, fmtTracGrouped } from '../../amounts.js';
import { anyGas, bestTrac, canPayOffer, ethTogether } from '../../parts/wallets.js';
import { ItemRow, type ItemTone as Tone } from '../../../components/ds/ItemRow.js';
import { CopyButton } from '../../parts/CopyButton.js';
import { ExternalMark } from '../../../components/ds/ExternalMark.js';

interface Step { id: string; done: boolean | null; title: string; body?: string; actions?: React.ReactNode }

export function stepsLeft(r: Readiness): number {
  return stepsOf(r, () => undefined, () => undefined, false).filter((s) => s.done === false || s.done === null).length;
}

function stepsOf(r: Readiness, onAdd: () => void, onRecheck: () => void, checking: boolean): Step[] {
  const stakeOk = BigInt(r.stake) >= BigInt(r.minimumStake);
  const wallets = r.operational.wallets;
  const gasOk = anyGas(wallets);
  const tracOk = canPayOffer(wallets, r.offerCost);
  // Funds go to any operational wallet: the first is the one to copy.
  const first = wallets[0]?.address;
  return [
    { id: 'core', done: r.role === 'core', title: copy('start.core'), body: copy('start.core.body', { id: r.identityId ?? '—' }) },
    {
      id: 'stake', done: stakeOk, title: copy('start.stake', { stake: fmtTracGrouped(r.stake), min: fmtTracGrouped(r.minimumStake) }), body: copy('start.stake.body'),
      actions: r.stakingUrl ? <a className="ds-btn" href={r.stakingUrl} target="_blank" rel="noreferrer" data-copy="start.staking">{copy('start.staking')}<ExternalMark /></a> : undefined,
    },
    { id: 'table', done: r.shardingTable, title: copy('start.table'), body: r.shardingTable ? undefined : copy('start.table.body') },
    {
      id: 'graph', done: r.graph?.admitted ?? false, title: copy('start.graph'), body: copy(r.graph?.admitted ? 'start.graph.body' : 'start.graph.waiting', { graph: r.graph?.id ?? '—' }),
      actions: <button type="button" className="ds-btn" data-testid="mkt-start-recheck" data-copy="start.recheck" disabled={checking} onClick={onRecheck}>{checking ? copy('state.working') : <><RefreshCw size={14} aria-hidden="true" />{copy('start.recheck')}</>}</button>,
    },
    {
      id: 'gas', done: gasOk, title: copy('start.gas', { eth: ethTogether(wallets), n: wallets.length }), body: copy('start.gas.body', { n: r.operational.batches }),
      actions: first ? <CopyButton value={first} testId="mkt-start-copy-gas" /> : undefined,
    },
    {
      id: 'trac', done: tracOk, title: copy('start.trac', { trac: fmtTrac(bestTrac(wallets)) }), body: copy('start.trac.body', { cost: fmtTrac(r.offerCost) }),
      actions: first ? <CopyButton value={first} testId="mkt-start-copy-trac" /> : undefined,
    },
    {
      id: 'service', done: r.services > 0 ? true : null, title: copy('start.service'), body: copy('start.service.body'),
      actions: r.services > 0 ? undefined : <button type="button" className="ds-btn ds-primary" data-testid="mkt-start-add" data-copy="services.add" onClick={onAdd}><Plus size={14} aria-hidden="true" />{copy('services.add')}</button>,
    },
  ];
}

const toneOf = (done: boolean | null): Tone => (done === true ? 'success' : done === false ? 'danger' : 'neutral');

export function StartSelling({ readiness: r, onAdd, onRecheck, checking, collapsible }: {
  readiness: Readiness; onAdd: () => void; onRecheck: () => void; checking: boolean;
  /** A node that sells already sees the checklist folded, with what is left. */
  collapsible: boolean;
}): React.ReactElement {
  const [open, setOpen] = useState(!collapsible);
  if (r.role === 'edge') {
    return (
      <Card data-testid="mkt-start-selling" data-state="edge">
        <h2 data-copy="start.title">{copy('start.title')}</h2>
        <ItemRow tone="danger" testId="mkt-start-edge" title={<strong data-copy="start.edge">{copy('start.edge')}</strong>} reason={copy('start.edge.body')} />
      </Card>
    );
  }
  const steps = stepsOf(r, onAdd, onRecheck, checking);
  const left = steps.filter((s) => s.done !== true).length;
  const leftKey: CopyKey = left === 0 ? 'start.allset' : left === 1 ? 'start.left.one' : 'start.left';
  return (
    <Card data-testid="mkt-start-selling" data-state={left === 0 ? 'ready' : 'open'} data-left={left}>
      <div className="mkt-cardhead">
        <h2 data-copy="start.title">{copy('start.title')}</h2>
        <span className="mkt-fork">
          <span className="mkt-sec mkt-sm" data-copy={leftKey}>{copy(leftKey, { n: left })}</span>
          {collapsible && <button type="button" className="ds-btn ds-ghost ds-sm" aria-expanded={open} data-testid="mkt-start-toggle" data-copy={open ? 'start.hide' : 'start.show'} onClick={() => setOpen((o) => !o)}>{open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}{copy(open ? 'start.hide' : 'start.show')}</button>}
        </span>
      </div>
      {open && (
        <>
          <p className="mkt-sec mkt-sm" data-copy="start.intro">{copy('start.intro')}</p>
          {steps.map((s) => (
            <ItemRow key={s.id} tone={toneOf(s.done)} testId={`mkt-start-${s.id}`} state={s.done === true ? 'done' : 'open'} title={<strong>{s.title}</strong>} actions={s.actions}>
              {s.body ? <span className="mkt-muted mkt-xs">{s.body}</span> : null}
            </ItemRow>
          ))}
          <h3 data-copy="start.later">{copy('start.later')}</h3>
          <ItemRow tone={r.proved ? 'success' : 'warning'} testId="mkt-start-proof" state={r.proved ? 'done' : 'open'}
            title={<strong data-copy={r.proved ? 'start.proved' : 'start.proof'}>{copy(r.proved ? 'start.proved' : 'start.proof', { n: r.epoch })}</strong>}>
            <span className="mkt-muted mkt-xs" data-copy="start.proof.body">{copy('start.proof.body')}</span>
          </ItemRow>
        </>
      )}
    </Card>
  );
}
