// Add a service in six steps, without the config file: connect the backend,
// make a test call, describe it, price it, preview the buyer's card, and list
// it. A model is sold per token from its API; a saved query or an approved
// Graph Computer program of a graph this node may sell is sold per call, paid
// from buyers' knowledge budgets. Listing saves the service to the node's
// settings (in the shapes of marketplace.seller.services and .calls) and
// publishes its offer from the next epoch, which costs TRAC.
import React, { useMemo, useState } from 'react';
import { Card } from '../../../components/ds/Card.js';
import { Note } from '../../../components/ds/Note.js';
import { Check } from 'lucide-react';
import { copy, type CopyKey } from '../../copy.generated.js';
import { marketplaceApi } from '../../api/client.js';
import { pendingApi } from '../../api/pending-client.js';
import type { MarketplaceStatus, SellableOperation, SellableQuery, SellerService, ServiceSetup, TestCallResult } from '../../api/pending-types.js';
import { fmtTrac, modelName, weiOfPrice } from '../../amounts.js';
import { bestTrac, canPayOffer } from '../../parts/wallets.js';
import { ErrorCard, useLoad } from '../../shared.js';
import { Facts } from '../../parts/Item.js';
import { priceText } from '../../parts/price.js';
import { ConnectStep, DescribeStep, PreviewStep, PriceStep, TestStep, connected, freshDraft, unitOf, type AddDraft } from './addSteps.js';

const STEPS: CopyKey[] = ['add.step.connect', 'add.step.test', 'add.step.describe', 'add.step.price', 'add.step.preview', 'add.step.list'];

const whole = (s: string, min: number, max: number): number | null => {
  const n = Number(s);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** The service as the node's settings would hold it, or null while a field is not valid. */
export function setupOf(d: AddDraft): ServiceSetup | null {
  const price = weiOfPrice(d.price, unitOf(d.kind));
  const capacity = whole(d.capacity, 1, 1_024);
  if (!price || capacity === null) return null;
  if (d.kind === 'model') {
    return {
      kind: 'model',
      config: { model: d.urn.trim(), pricePerUnit: price.toString(), capacity, provenance: d.provenance, tools: d.tools, backend: { kind: d.backendKind, baseUrl: d.baseUrl.trim(), model: d.backendModel.trim() } },
      ...(d.key ? { backendKey: d.key } : {}),
    };
  }
  const timeoutS = whole(d.timeoutS, 1, 100);
  const kib = whole(d.maxKiB, 1, 1_024);
  if (timeoutS === null || kib === null) return null;
  const limits = { pricePerUnit: price.toString(), capacity, timeoutMs: timeoutS * 1000, maxResultBytes: kib * 1024 };
  if (d.kind === 'catalog-query') {
    const maxRows = whole(d.maxRows, 1, 1_000);
    if (maxRows === null) return null;
    return { kind: 'catalog-query', config: { kind: 'catalog-query', contextGraphId: d.graphId, query: d.queryIri, ...limits, maxRows } };
  }
  return { kind: 'graph-operation', config: { kind: 'graph-operation', contextGraphId: d.graphId, operationIri: d.operationIri, invokeAs: d.invokeAs, ...limits } };
}

/**
 * What a test call sends: the setup with a placeholder price, since Test comes before Price. A pasted backend key goes
 * with it, since the node calls the backend as a buyer's call would; it keeps nothing from a test call.
 */
function testSetupOf(d: AddDraft): ServiceSetup | null {
  return setupOf({ ...d, price: '1' });
}

export function AddService({ status, onClose, onAdded }: { status: MarketplaceStatus | null; onClose: () => void; onAdded: (s: SellerService) => void }): React.ReactElement {
  const [step, setStep] = useState(0);
  const [d, setD] = useState<AddDraft>(() => freshDraft('model'));
  const [test, setTest] = useState<TestCallResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const sellable = useLoad(() => pendingApi.sellable());
  const services = useLoad(() => pendingApi.services());
  const readiness = useLoad(() => pendingApi.readiness());
  const catalog = useLoad(() => marketplaceApi.catalog());
  const next = (status?.epoch ?? 0) + 1;
  const set = (patch: Partial<AddDraft>) => {
    setD((x) => ({ ...x, ...patch }));
    // A changed backend, backend key or target needs a new test call: a test passed with one key says nothing of another.
    if (['kind', 'baseUrl', 'backendModel', 'key', 'urn', 'backendKind', 'graphId', 'queryIri', 'operationIri', 'invokeAs'].some((k) => k in patch)) setTest(null);
  };
  const sold = useMemo(() => new Set((services.data?.services ?? []).map((s) => s.target)), [services.data]);
  const graph = sellable.data?.graphs.find((g) => g.id === d.graphId) ?? null;
  const picked: SellableQuery | SellableOperation | null = d.kind === 'catalog-query' ? graph?.queries.find((q) => q.iri === d.queryIri) ?? null
    : d.kind === 'graph-operation' ? graph?.operations.find((o) => o.iri === d.operationIri) ?? null : null;
  const name = d.kind === 'model' ? modelName(d.urn.trim()) || copy('add.unnamed') : picked?.name ?? copy('add.unnamed');
  // The other sellers of the same service this epoch, from the catalog: a model by its URN.
  const others = (catalog.data?.services.find((s) => s.label === d.urn.trim())?.offers ?? []).map((o) => ({ seller: o.seller, price: o.pricePerUnit }));
  const setup = setupOf(d);
  const can: boolean[] = [connected(d), !!test?.ok, !!testSetupOf(d), !!setup, true, !!setup];
  const runTest = () => {
    const s = testSetupOf(d);
    if (!s || busy) return;
    let inputs: unknown;
    if (d.kind === 'graph-operation') { try { inputs = JSON.parse(d.programInputs); } catch { inputs = []; } }
    if (d.kind === 'catalog-query') inputs = Object.fromEntries((picked && 'parameters' in picked ? picked.parameters : []).map((p) => [p.name, d.inputs[p.name] ?? String(p.defaultValue ?? '')]));
    setBusy(true); setErr(null);
    pendingApi.testService({ setup: s, inputs }).then(setTest).catch(setErr).finally(() => setBusy(false));
  };
  const list = () => {
    if (!setup || busy) return;
    setBusy(true); setErr(null);
    pendingApi.addService({ setup, fromEpoch: next }).then(onAdded).catch(setErr).finally(() => setBusy(false));
  };
  const r = readiness.data;
  const short = r ? !canPayOffer(r.operational.wallets, r.offerCost) : false;
  return (
    <Card className="mkt-gate" data-testid="mkt-add-service" data-step={step}>
      <h2 data-copy="add.title">{copy('add.title')}</h2>
      <ol className="mkt-steps" aria-label={copy('add.title')}>
        {STEPS.map((k, i) => {
          const state = i < step ? 'done' : i === step ? 'now' : 'todo';
          return (
            <li key={k} className={`mkt-step ${state}`} aria-current={state === 'now' ? 'step' : undefined}>
              <span className="mkt-step-n" aria-hidden="true">{state === 'done' ? <Check size={12} /> : i + 1}</span>
              {state === 'done'
                ? <button type="button" className="ds-btn ds-link" data-copy={k} onClick={() => setStep(i)}>{copy(k)}</button>
                : <span data-copy={k}>{copy(k)}</span>}
            </li>
          );
        })}
      </ol>
      {step === 0 && <ConnectStep d={d} set={set} sellable={sellable.data} sold={sold} />}
      {step === 1 && <TestStep d={d} set={set} parameters={picked && 'parameters' in picked ? picked.parameters : []} result={test} busy={busy} onTest={runTest} />}
      {step === 2 && <DescribeStep d={d} set={set} picked={picked} />}
      {step === 3 && <PriceStep d={d} set={set} others={others} fx={status?.fx ?? catalog.data?.fx ?? null} next={next} />}
      {step === 4 && <PreviewStep d={d} name={name} sellers={others.length + 1} provenance={d.provenance} />}
      {step === 5 && setup && (
        <div className="mkt-flow" data-testid="mkt-add-list">
          <h3 data-copy="add.list.title">{copy('add.list.title', { name, n: next })}</h3>
          <Facts rows={[
            { key: 'add.list.price', value: priceText(setup.config.pricePerUnit, unitOf(d.kind)) },
            { key: 'add.list.saves', value: copy(d.kind === 'model' ? 'add.list.saves.model' : 'add.list.saves.call') },
            { key: 'add.list.offer', value: r ? copy('add.list.offer.value', { cost: fmtTrac(r.offerCost), trac: fmtTrac(bestTrac(r.operational.wallets)) }) : '—' },
            { key: 'add.list.from', value: copy('add.list.from.value', { n: next }) },
          ]} />
          {d.kind === 'model' && d.key ? <p className="mkt-muted mkt-xs" data-copy="add.list.key">{copy('add.list.key')}</p> : null}
          {short && <Note role="note" data-testid="mkt-add-short" data-copy="add.list.short">{copy('add.list.short', { trac: fmtTrac(bestTrac(r!.operational.wallets)), cost: fmtTrac(r!.offerCost) })}</Note>}
        </div>
      )}
      {err ? <ErrorCard err={err} /> : null}
      <div className="mkt-fork mkt-gate-actions">
        <button type="button" className="ds-btn" data-testid="mkt-add-cancel" data-copy="ctl.cancel" onClick={onClose}>{copy('ctl.cancel')}</button>
        {step > 0 && <button type="button" className="ds-btn" data-testid="mkt-add-back" data-copy="add.back" onClick={() => setStep((s) => s - 1)}>{copy('add.back')}</button>}
        {step < 5
          ? <button type="button" className="ds-btn ds-primary" data-testid="mkt-add-next" data-copy={`add.next.${step}`} disabled={!can[step]} onClick={() => setStep((s) => s + 1)}>{copy(`add.next.${step}` as CopyKey)}</button>
          : <button type="button" className="ds-btn ds-primary" data-testid="mkt-add-list-cta" data-copy="add.list.cta" disabled={!setup || busy} onClick={list}>{busy ? copy('state.working') : copy('add.list.cta')}</button>}
      </div>
    </Card>
  );
}
