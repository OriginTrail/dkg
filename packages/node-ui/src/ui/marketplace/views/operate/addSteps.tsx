// The step bodies of Add a service: connect the backend (a model's API, or a
// saved query or approved program of a graph this node may sell), make a test
// call, describe it, price it, and preview the buyer's card. AddService.tsx
// holds the draft and the List step.
import React from 'react';
import { Note } from '../../../components/ds/Note.js';
import { Card } from '../../../components/ds/Card.js';
import { Badge } from '../../../components/ds/Badge.js';
import { copy, type CopyKey } from '../../copy.generated.js';
import type { CallParameter, SellableAnswer, SellableOperation, SellableQuery, SellerService, TestCallResult } from '../../api/pending-types.js';
import type { Fx } from '../../api/types.js';
import { fmtHex, usdOf, usdPerMillion, weiOfPrice, type PriceUnit } from '../../amounts.js';
import { priceText, priceUnitText, sellersText } from '../../parts/price.js';

export type AddKind = 'model' | 'catalog-query' | 'graph-operation';

/** Everything the six steps collect, as typed. */
export interface AddDraft {
  kind: AddKind;
  backendKind: 'openai' | 'llamacpp';
  baseUrl: string;
  backendModel: string;
  urn: string;
  key: string;
  provenance: 'weights-pinned' | 'upstream-claimed';
  tools: boolean;
  graphId: string;
  queryIri: string;
  operationIri: string;
  invokeAs: string;
  capacity: string;
  timeoutS: string;
  maxRows: string;
  maxKiB: string;
  price: string;
  inputs: Record<string, string>;
  programInputs: string;
}

export const unitOf = (kind: AddKind): PriceUnit => (kind === 'model' ? 'token' : 'call');

export function freshDraft(kind: AddKind = 'model'): AddDraft {
  return {
    kind, backendKind: 'openai', baseUrl: '', backendModel: '', urn: '', key: '', provenance: 'upstream-claimed', tools: true,
    graphId: '', queryIri: '', operationIri: '', invokeAs: '',
    capacity: kind === 'model' ? '4' : '2', timeoutS: kind === 'graph-operation' ? '40' : '30', maxRows: '1000', maxKiB: '1024',
    price: kind === 'model' ? '' : '', inputs: {}, programInputs: '[]',
  };
}

type Set = (patch: Partial<AddDraft>) => void;

/** Why a saved query cannot be sold, or null when it can. */
export function cannotSell(g: SellableAnswer['graphs'][number], q: SellableQuery | SellableOperation, sold: ReadonlySet<string>): CopyKey | null {
  if (sold.has(q.iri)) return 'add.cant.sold';
  if (g.access === 'private' && !g.ownedByThisNode) return 'add.cant.owner';
  if ('select' in q && !q.select) return 'add.cant.select';
  if ('view' in q && q.view !== 'verifiable-memory') return 'add.cant.view';
  return null;
}

const urlOk = (u: string) => { try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:'; } catch { return false; } };

/** Whether Connect has all it needs. */
export function connected(d: AddDraft): boolean {
  if (d.kind === 'model') return urlOk(d.baseUrl) && d.backendModel.trim() !== '' && /^urn:dkg:model:\S+$/.test(d.urn.trim());
  if (d.kind === 'catalog-query') return d.graphId !== '' && d.queryIri !== '';
  return d.graphId !== '' && d.operationIri !== '' && d.invokeAs !== '';
}

function Field({ label, children }: { label: CopyKey; children: React.ReactNode }): React.ReactElement {
  return <label className="mkt-field"><span data-copy={label}>{copy(label)}</span><span>{children}</span></label>;
}

export function ConnectStep({ d, set, sellable, sold }: { d: AddDraft; set: Set; sellable: SellableAnswer | null; sold: ReadonlySet<string> }): React.ReactElement {
  const graph = sellable?.graphs.find((g) => g.id === d.graphId) ?? null;
  return (
    <div className="mkt-flow" data-testid="mkt-add-connect">
      <div className="mkt-choices mkt-choices--row" role="radiogroup" aria-label={copy('add.kind')}>
        {(['model', 'catalog-query', 'graph-operation'] as const).map((k) => (
          <label key={k} className={`mkt-choice${d.kind === k ? ' on' : ''}`} data-testid={`mkt-add-kind-${k}`}>
            <input type="radio" name="add-kind" checked={d.kind === k} onChange={() => set({ ...freshDraft(k) })} />
            <span className="mkt-choice-text"><strong data-copy={`add.kind.${k}`}>{copy(`add.kind.${k}` as CopyKey)}</strong><span className="mkt-muted mkt-xs" data-copy={`add.kind.${k}.body`}>{copy(`add.kind.${k}.body` as CopyKey)}</span></span>
          </label>
        ))}
      </div>
      {d.kind === 'model' && (
        <>
          <Field label="add.backend">
            <select className="ds-input mkt-input" value={d.backendKind} aria-label={copy('add.backend')} data-testid="mkt-add-backend" onChange={(e) => set({ backendKind: e.target.value as AddDraft['backendKind'], provenance: e.target.value === 'llamacpp' ? 'weights-pinned' : 'upstream-claimed', tools: e.target.value !== 'llamacpp' })}>
              <option value="openai">{copy('add.backend.openai')}</option>
              <option value="llamacpp">{copy('add.backend.llamacpp')}</option>
            </select>
          </Field>
          <Field label="add.url"><input className="ds-input mkt-input mkt-mono" aria-label={copy('add.url')} value={d.baseUrl} placeholder="http://127.0.0.1:8080/v1" aria-invalid={d.baseUrl !== '' && !urlOk(d.baseUrl)} data-testid="mkt-add-url" onChange={(e) => set({ baseUrl: e.target.value })} /></Field>
          <Field label="add.backendmodel"><input className="ds-input mkt-input mkt-mono" aria-label={copy('add.backendmodel')} value={d.backendModel} placeholder="qwen2.5-32b-instruct" data-testid="mkt-add-backendmodel" onChange={(e) => set({ backendModel: e.target.value })} /></Field>
          <Field label="add.urn"><input className="ds-input mkt-input mkt-mono" aria-label={copy('add.urn')} value={d.urn} placeholder="urn:dkg:model:qwen2.5-32b-instruct" data-testid="mkt-add-urn" onChange={(e) => set({ urn: e.target.value })} /></Field>
          <p className="mkt-muted mkt-xs" data-copy="add.urn.note">{copy('add.urn.note')}</p>
          <Field label="add.key"><input type="password" autoComplete="off" className="ds-input mkt-input mkt-mono" aria-label={copy('add.key')} value={d.key} data-testid="mkt-add-key" onChange={(e) => set({ key: e.target.value })} /></Field>
          <p className="mkt-muted mkt-xs" data-copy="add.key.note">{copy('add.key.note')}</p>
        </>
      )}
      {d.kind !== 'model' && (
        <>
          <Field label="add.graph">
            <select className="ds-input mkt-input" value={d.graphId} aria-label={copy('add.graph')} data-testid="mkt-add-graph" onChange={(e) => set({ graphId: e.target.value, queryIri: '', operationIri: '', invokeAs: '' })}>
              <option value="">{copy('add.graph.pick')}</option>
              {sellable?.graphs.map((g) => <option key={g.id} value={g.id}>{copy(g.access === 'private' ? 'add.graph.private' : 'add.graph.public', { name: g.name })}</option>)}
            </select>
          </Field>
          {!sellable && <div className="mkt-muted mkt-xs" data-copy="state.loading">{copy('state.loading')}</div>}
          {graph && (d.kind === 'catalog-query' ? graph.queries : graph.operations).length === 0 && (
            <div className="mkt-muted mkt-xs" data-copy={d.kind === 'catalog-query' ? 'add.none.queries' : 'add.none.programs'}>{copy(d.kind === 'catalog-query' ? 'add.none.queries' : 'add.none.programs')}</div>
          )}
          {graph && (d.kind === 'catalog-query' ? graph.queries : graph.operations).map((q) => {
            const why = cannotSell(graph, q, sold);
            const picked = d.kind === 'catalog-query' ? d.queryIri === q.iri : d.operationIri === q.iri;
            return (
              <label key={q.iri} className={`mkt-choice${picked ? ' on' : ''}${why ? ' off' : ''}`} data-testid={`mkt-add-pick-${q.iri}`} data-sellable={!why}>
                <input type="radio" name="add-target" disabled={!!why} checked={picked}
                  onChange={() => set(d.kind === 'catalog-query' ? { queryIri: q.iri } : { operationIri: q.iri, invokeAs: (q as SellableOperation).invokeAs[0] ?? '' })} />
                <span className="mkt-choice-text">
                  <strong data-copy="_data">{q.name}</strong>
                  {q.description ? <span className="mkt-muted mkt-xs" data-copy="_data">{q.description}</span> : null}
                  {why ? <span className="mkt-errline mkt-xs" data-copy={why}>{copy(why)}</span> : null}
                </span>
              </label>
            );
          })}
          {d.kind === 'graph-operation' && d.operationIri && graph && (
            <Field label="add.invokeas">
              <select className="ds-input mkt-input mkt-mono" value={d.invokeAs} aria-label={copy('add.invokeas')} data-testid="mkt-add-invokeas" onChange={(e) => set({ invokeAs: e.target.value })}>
                {graph.operations.find((o) => o.iri === d.operationIri)?.invokeAs.map((a) => <option key={a} value={a}>{fmtHex(a)}</option>)}
              </select>
            </Field>
          )}
        </>
      )}
    </div>
  );
}

/** The parameter fields of a saved query's test call. */
function ParameterFields({ parameters, values, onChange }: { parameters: CallParameter[]; values: Record<string, string>; onChange: (v: Record<string, string>) => void }): React.ReactElement {
  return (
    <>
      {parameters.map((p) => (
        <label key={p.name} className="mkt-field">
          <span data-copy="_data">{p.label ?? p.name}</span>
          <input className="ds-input mkt-input mkt-mono" value={values[p.name] ?? String(p.defaultValue ?? '')} data-testid={`mkt-add-input-${p.name}`} onChange={(e) => onChange({ ...values, [p.name]: e.target.value })} />
        </label>
      ))}
    </>
  );
}

export function TestStep({ d, set, parameters, result, busy, onTest }: {
  d: AddDraft; set: Set; parameters: CallParameter[]; result: TestCallResult | null; busy: boolean; onTest: () => void;
}): React.ReactElement {
  return (
    <div className="mkt-flow" data-testid="mkt-add-test">
      <p className="mkt-sec mkt-sm" data-copy="add.test.body">{copy('add.test.body')}</p>
      {d.kind === 'catalog-query' && <ParameterFields parameters={parameters} values={d.inputs} onChange={(inputs) => set({ inputs })} />}
      {d.kind === 'graph-operation' && (
        <label className="mkt-field"><span data-copy="add.test.inputs">{copy('add.test.inputs')}</span>
          <textarea className="ds-input mkt-input mkt-mono" rows={3} value={d.programInputs} data-testid="mkt-add-program-inputs" onChange={(e) => set({ programInputs: e.target.value })} /></label>
      )}
      <div className="mkt-fork">
        <button type="button" className="ds-btn" data-testid="mkt-add-test-run" data-copy="add.test.run" disabled={busy} onClick={onTest}>{busy ? copy('state.working') : copy('add.test.run')}</button>
      </div>
      {result && (
        <Note tone={result.ok ? 'success' : 'danger'} stack={!result.ok} role="status" data-testid="mkt-add-test-result" data-ok={result.ok}>
          <strong data-copy={result.ok ? 'add.test.ok' : 'add.test.failed'}>
            {copy(result.ok ? 'add.test.ok' : 'add.test.failed', { ms: result.latencyMs.toLocaleString('en-US'), size: sizeText(result) })}
          </strong>
          {result.ok ? <span className="mkt-mono mkt-xs" data-copy="_data">{result.sample}</span> : <span className="mkt-xs" data-copy="_data">{result.problem}</span>}
        </Note>
      )}
    </div>
  );
}

function sizeText(r: TestCallResult): string {
  if (r.size.tokens !== undefined) return copy('add.size.tokens', { n: r.size.tokens });
  if (r.size.rows !== undefined) return copy('add.size.rows', { n: r.size.rows, bytes: (r.size.bytes ?? 0).toLocaleString('en-US') });
  return copy('add.size.bytes', { n: (r.size.bytes ?? 0).toLocaleString('en-US') });
}

export function DescribeStep({ d, set, picked }: { d: AddDraft; set: Set; picked: SellableQuery | SellableOperation | null }): React.ReactElement {
  const limit = (label: CopyKey, key: 'capacity' | 'timeoutS' | 'maxRows' | 'maxKiB', unit: CopyKey | null, testId: string) => (
    <Field label={label}>
      <input className="ds-input mkt-input mkt-input--short" inputMode="numeric" aria-label={copy(label)} value={d[key]} data-testid={testId} onChange={(e) => set({ [key]: e.target.value } as Partial<AddDraft>)} />
      {unit ? <> <span className="mkt-muted mkt-xs" data-copy={unit}>{copy(unit)}</span></> : null}
    </Field>
  );
  if (d.kind === 'model') {
    return (
      <div className="mkt-flow" data-testid="mkt-add-describe">
        <div className="mkt-choices" role="radiogroup" aria-label={copy('add.provenance')}>
          {(['weights-pinned', 'upstream-claimed'] as const).map((p) => (
            <label key={p} className={`mkt-choice${d.provenance === p ? ' on' : ''}`} data-testid={`mkt-add-prov-${p}`}>
              <input type="radio" name="add-prov" checked={d.provenance === p} onChange={() => set({ provenance: p })} />
              <span className="mkt-choice-text"><strong data-copy={p === 'weights-pinned' ? 'prov.pinned' : 'prov.claimed'}>{copy(p === 'weights-pinned' ? 'prov.pinned' : 'prov.claimed')}</strong>
                <span className="mkt-muted mkt-xs" data-copy={p === 'weights-pinned' ? 'prov.pinned.tip' : 'prov.claimed.tip'}>{copy(p === 'weights-pinned' ? 'prov.pinned.tip' : 'prov.claimed.tip')}</span></span>
            </label>
          ))}
        </div>
        <label className="mkt-check"><input type="checkbox" checked={d.tools} data-testid="mkt-add-tools" onChange={(e) => set({ tools: e.target.checked })} /><span data-copy="editor.tools">{copy('editor.tools')}</span></label>
        {limit('editor.capacity', 'capacity', null, 'mkt-add-capacity')}
      </div>
    );
  }
  return (
    <div className="mkt-flow" data-testid="mkt-add-describe">
      {picked && (
        <div className="ds-card-nested mkt-form">
          <strong data-copy="_data">{picked.name}</strong>
          {picked.description ? <span className="mkt-sec mkt-sm" data-copy="_data">{picked.description}</span> : null}
          {'parameters' in picked && <span className="mkt-muted mkt-xs" data-copy="add.describe.params">{copy('add.describe.params', { list: picked.parameters.map((p) => p.label ?? p.name).join(', ') || copy('add.describe.params.none') })}</span>}
          {'programIri' in picked && <span className="mkt-muted mkt-xs mkt-mono" data-copy="add.describe.program">{copy('add.describe.program', { hash: fmtHex(picked.sourceHash) })}</span>}
        </div>
      )}
      <p className="mkt-muted mkt-xs" data-copy={d.kind === 'catalog-query' ? 'add.describe.query.note' : 'add.describe.program.note'}>{copy(d.kind === 'catalog-query' ? 'add.describe.query.note' : 'add.describe.program.note')}</p>
      {limit('editor.capacity', 'capacity', null, 'mkt-add-capacity')}
      {limit('add.limit.time', 'timeoutS', 'add.limit.seconds', 'mkt-add-timeout')}
      {d.kind === 'catalog-query' && limit('add.limit.rows', 'maxRows', null, 'mkt-add-rows')}
      {limit('add.limit.bytes', 'maxKiB', 'add.limit.kib', 'mkt-add-bytes')}
    </div>
  );
}

export function PriceStep({ d, set, others, fx, next }: { d: AddDraft; set: Set; others: Array<{ seller: number; price: string }>; fx: Fx | null; next: number }): React.ReactElement {
  const unit = unitOf(d.kind);
  const wei = weiOfPrice(d.price, unit);
  const usd = wei && fx?.tracUsd != null ? (unit === 'token' ? copy('catalog.fx.reference', { usd: usdPerMillion(wei, fx.tracUsd) ?? '' }) : `${usdOf(wei, fx.tracUsd)} at the ${copy('catalog.fx.reference.short')}`) : '';
  return (
    <div className="mkt-flow" data-testid="mkt-add-price">
      <Field label={unit === 'call' ? 'editor.price.call' : 'editor.price.token'}>
        <input className="ds-input mkt-input mkt-input--short" inputMode="decimal" aria-label={copy(unit === 'call' ? 'editor.price.call' : 'editor.price.token')} value={d.price} aria-invalid={d.price !== '' && !wei} data-testid="mkt-add-price-input" onChange={(e) => set({ price: e.target.value })} />{' '}
        <span className="mkt-muted mkt-xs">{priceUnitText(unit)}</span>{usd ? <span className="mkt-muted mkt-xs"> {usd}</span> : null}
      </Field>
      <p className="mkt-muted mkt-xs" data-copy="editor.others">
        {others.length ? copy('editor.others', { list: others.map((o) => copy('editor.other', { seller: o.seller, price: priceText(o.price, unit) })).join(', ') }) : copy('editor.others.none')} {copy('editor.route')}
      </p>
      <div className="mkt-choice on" data-testid="mkt-add-from">
        <span className="mkt-choice-text"><strong data-copy="editor.standing">{copy('editor.standing', { n: next })}</strong><span className="mkt-muted mkt-xs" data-copy="editor.standing.body">{copy('editor.standing.body')}</span></span>
      </div>
      <p className="mkt-muted mkt-xs" data-copy="add.price.note">{copy('add.price.note')}</p>
    </div>
  );
}

/** The service as a buyer's node shows it in Browse. */
export function PreviewStep({ d, name, sellers, provenance }: { d: AddDraft; name: string; sellers: number; provenance: SellerService['provenance'] }): React.ReactElement {
  const unit = unitOf(d.kind);
  const wei = weiOfPrice(d.price, unit) ?? 0n;
  return (
    <div className="mkt-flow" data-testid="mkt-add-preview">
      <p className="mkt-sec mkt-sm" data-copy="add.preview.body">{copy('add.preview.body')}</p>
      <Card className="mkt-mcard mkt-preview-card">
        <h3 data-copy="_data">{name}</h3>
        <div className="mkt-mhead">
          <span className="mkt-sec mkt-sm" data-copy="add.preview.meta">
            {copy(d.kind === 'model' ? (d.tools ? 'add.preview.meta.tools' : 'add.preview.meta') : d.kind === 'catalog-query' ? 'add.preview.meta.query' : 'add.preview.meta.program', { sellers: sellersText(sellers), graph: d.graphId })}
          </span>
          {d.kind === 'model' && <Badge tone="neutral" data-copy={provenance === 'weights-pinned' ? 'prov.pinned' : 'prov.claimed'}>{copy(provenance === 'weights-pinned' ? 'prov.pinned' : 'prov.claimed')}</Badge>}
        </div>
        <span className="mkt-figure mkt-sec" data-copy="add.preview.price">{copy('add.preview.price', { price: priceText(wei, unit) })}</span>
      </Card>
    </div>
  );
}
