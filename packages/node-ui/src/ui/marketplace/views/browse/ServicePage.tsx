// A service's page: what it is, what this epoch's budget has left for it,
// and a row per seller with its price, where that price stands against the
// others', the next epoch's price, what this node measured of it and what it
// served last epoch. A knowledge service also shows what it runs: its graph,
// the saved query or operation, its inputs and its limits. Each seller can be
// called from the Playground; the node otherwise picks the seller per call.
import React from 'react';
import { Check } from 'lucide-react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy, type CopyKey } from '../../copy.generated.js';
import { marketplaceApi, nodeTakes } from '../../api/client.js';
import type { Budget, CatalogAnswer, Service } from '../../api/types.js';
import type { CallFacts } from '../../api/pending-types.js';
import { fmtTrac } from '../../amounts.js';
import { ErrorCard, useLoad } from '../../shared.js';
import { Facts } from '../../parts/Item.js';
import { sellersText } from '../../parts/price.js';
import { NextPrice, ProvBadge, SellerChip, Standing, UnitPrice, isKnowledge, sellerLabel, serviceName, unitOf } from './bits.js';
import { atCeiling, sellersOf } from './listing.js';

const kb = (bytes: number) => Math.round(bytes / 1024).toLocaleString('en-US');

function Definition({ call }: { call: CallFacts }): React.ReactElement {
  const l = call.limits;
  const limits = l.maxRows !== undefined
    ? copy('browse.def.limits.rows', { rows: l.maxRows.toLocaleString('en-US'), kb: kb(l.maxResultBytes), s: l.timeoutMs / 1000 })
    : copy('browse.def.limits.norows', { kb: kb(l.maxResultBytes), s: l.timeoutMs / 1000 });
  const inputs = call.parameters && call.parameters.length > 0
    ? call.parameters.map((p) => copy(p.required ? 'browse.def.param.required' : 'browse.def.param', { name: p.name, type: p.type })).join(', ')
    : copy('browse.def.inputs.list');
  return (
    <div className="ds-card mkt-card" data-testid="mkt-service-definition">
      <h2 data-copy="browse.def.title">{copy('browse.def.title')}</h2>
      {call.description && <p className="mkt-sec mkt-sm" data-copy="_data">{call.description}</p>}
      <Facts rows={[
        { key: 'browse.def.graph', value: <span className="mkt-mono">{call.contextGraphId}</span> },
        { key: call.kind === 'graph-operation' ? 'browse.def.operation' : 'browse.def.query', value: <span className="mkt-mono mkt-wrapall">{call.target}</span> },
        ...(call.programIri ? [{ key: 'browse.def.program' as CopyKey, value: <span className="mkt-mono mkt-wrapall">{call.programIri}</span> }] : []),
        { key: 'browse.def.inputs', value: inputs, testId: 'mkt-def-inputs' },
        { key: 'browse.def.limits', value: limits, testId: 'mkt-def-limits' },
      ]} />
      <p className="mkt-muted mkt-xs" data-copy="browse.def.note">{copy('browse.def.note')}</p>
    </div>
  );
}

export function ServicePage({ service, catalog, budget, onPlan, onSeller, onAdd, onTry }: {
  service: Service;
  catalog: CatalogAnswer;
  budget: Budget | undefined;
  onPlan: boolean;
  onSeller: (identityId: number) => void;
  onAdd: () => void;
  /** Open the Playground on this service, from one seller or from whichever the node picks. */
  onTry: (seller?: number) => void;
}): React.ReactElement {
  const d = useLoad(() => marketplaceApi.service(service.serviceId));
  const detail = d.data;
  const s = detail ?? service;
  const covered = s.covered;
  const fx = detail?.fx ?? catalog.fx;
  const knowledge = isKnowledge(s);
  // A call to one seller in particular, where the node takes the seller to call (PENDING_FIELDS).
  const sellerChoice = nodeTakes('callSeller');
  const unit = unitOf(s);
  const ceiling = budget ? atCeiling(budget) : false;
  // Tool support is known only from a seller's quote: until one is quoted, the page says it is not known.
  const kindKey: CopyKey = knowledge ? (s.call?.kind === 'graph-operation' ? 'browse.kind.program.long' : 'browse.kind.query.long')
    : s.tools === true ? 'browse.kind.model.tools' : s.tools === false ? 'browse.kind.model' : 'browse.kind.model.unknown';
  const budgetText = covered && ceiling ? copy('browse.budget.ceiling', { n: catalog.epoch + 1 })
    : covered ? copy('catalog.covered', { trac: fmtTrac(covered.left) })
      : onPlan ? copy('browse.budget.onplan', { n: catalog.epoch + 1 }) : copy('browse.budget.none');
  return (
    <>
      <div className="ds-card mkt-card" data-testid="mkt-model-page" data-service={service.serviceId} data-kind={knowledge ? 'knowledge' : 'model'}>
        <div className="mkt-cardhead">
          <h2 title={s.label} data-copy="_data">{serviceName(s)}</h2>
          <span className="mkt-fork">
            {covered && !ceiling && <Badge tone="success" data-copy="catalog.covered">{copy('catalog.covered', { trac: fmtTrac(covered.left) })}</Badge>}
            {covered && ceiling && <Badge tone="warning" data-copy="browse.ceiling">{copy('browse.ceiling')}</Badge>}
            <button type="button" className="ds-btn" data-testid="mkt-try" data-copy="browse.try" onClick={() => onTry()}>{copy('browse.try')}</button>
            {!covered && !onPlan && <button type="button" className="ds-btn ds-primary" data-testid="mkt-add-service" data-copy="catalog.add" onClick={onAdd}>{copy('catalog.add')}</button>}
          </span>
        </div>
        <Facts testId="mkt-service-facts" rows={[
          { key: 'browse.fact.kind', value: copy(kindKey) },
          { key: 'browse.fact.sellers', value: sellersText(sellersOf(s).length) },
          { key: 'browse.fact.price', value: <UnitPrice price={s.priceMin} unit={unit} fx={fx} from={s.priceMin !== s.priceMax} /> },
          { key: 'browse.fact.budget', value: budgetText, testId: 'mkt-service-budget' },
          ...(knowledge ? [] : [{ key: 'browse.fact.urn' as CopyKey, value: <span className="mkt-mono mkt-wrapall">{s.label}</span> }]),
        ]} />
      </div>
      {knowledge && s.call && <Definition call={s.call} />}
      <div className="ds-card mkt-card" data-testid="mkt-service-sellers">
        <h2 data-copy="browse.sellers.of">{copy('browse.sellers.of')}</h2>
        {d.err && !detail ? <ErrorCard err={d.err} onRetry={d.reload} /> : null}
        {!detail && !d.err && <div className="mkt-muted" data-copy="state.loading">{copy('state.loading')}</div>}
        {detail?.sellers.map((store) => {
          const o = store.offers.find((x) => x.serviceId === service.serviceId) ?? detail.offers.find((x) => x.seller === store.identityId);
          const last = store.recent.find((r) => r.epoch < catalog.epoch) ?? store.recent[0];
          const off = o?.available === false;
          return (
            <div key={store.identityId} className={`mkt-mhead mkt-prow${off ? ' off' : ''}`} data-testid={`mkt-provider-${store.identityId}`} data-available={o?.available ?? 'unknown'}>
              <span className="mkt-item-main">
                <span className="mkt-fork">
                  <button type="button" className="mkt-sellerlink" data-testid={`mkt-open-seller-${store.identityId}`} data-copy="_data" onClick={() => onSeller(store.identityId)}>
                    <strong>{sellerLabel(store.identityId, store.name)}</strong>
                  </button>
                  <SellerChip available={o?.available ?? store.available} />
                </span>
                {o && (
                  <span className="mkt-fork">
                    <UnitPrice price={o.pricePerUnit} unit={unit} fx={fx} />
                    <Standing offer={o} offers={detail.offers} />
                    <NextPrice offer={o} />
                  </span>
                )}
                <span className="mkt-muted mkt-xs" data-copy="model.measured">
                  {o && !knowledge ? <ProvBadge offers={[o]} /> : null}{o && !knowledge ? ' · ' : ''}
                  {copy('model.measured', {
                    latency: o?.measured.latencyMs != null ? copy('model.latency', { ms: o.measured.latencyMs }) : copy('model.latency.none'),
                    tps: knowledge ? copy('browse.percall') : o?.measured.tokensPerSecond != null ? copy('model.tps', { n: o.measured.tokensPerSecond }) : copy('model.tps.none'),
                  })}
                  {last ? ` · ${copy('model.served.last', { trac: fmtTrac(last.servedValue), epoch: last.epoch })}` : ''}
                </span>
              </span>
              <span className="mkt-item-actions">
                {sellerChoice && <button type="button" className="ds-btn ds-sm" data-testid={`mkt-try-${store.identityId}`} data-copy="browse.try.seller" disabled={off} onClick={() => onTry(store.identityId)}>{copy('browse.try.seller')}</button>}
                {covered
                  ? <span className="mkt-yours" data-copy="model.covered">{copy('model.covered')} <Check size={12} aria-hidden /></span>
                  : !onPlan && <button type="button" className="ds-btn ds-sm" data-testid={`mkt-add-${store.identityId}`} data-copy="catalog.add" onClick={onAdd}>{copy('catalog.add')}</button>}
              </span>
            </div>
          );
        })}
        <p className="mkt-muted mkt-xs" data-copy="model.route.note">{copy('model.route.note')}</p>
      </div>
    </>
  );
}
