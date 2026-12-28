// A service's card: its name, what it is and how many sellers offer it,
// the lowest price (the node picks the seller for each call), and what this
// epoch's budget has left for it, or "Add to plan". A knowledge card names
// its graph and whether it is a saved query or a program.
import React from 'react';
import { Card } from '../../../components/ds/Card.js';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { copy } from '../../copy.generated.js';
import type { Budget, Fx, Service } from '../../api/types.js';
import { fmtTrac } from '../../amounts.js';
import { sellersText } from '../../parts/price.js';
import { ProvBadge, UnitPrice, isKnowledge, serviceName, unitOf } from './bits.js';
import { atCeiling, sellersOf } from './listing.js';

export function ServiceCard({ service: s, fx, budget, onPlan, onOpen, onAdd }: {
  service: Service;
  fx: Fx;
  /** This epoch's budget for it, when the subscription funds it. */
  budget: Budget | undefined;
  /** On the plan the renewal job pays from the next epoch. */
  onPlan: boolean;
  onOpen: () => void;
  onAdd: () => void;
}): React.ReactElement {
  const off = s.offers.length > 0 && s.offers.every((o) => o.available === false);
  const knowledge = isKnowledge(s);
  const n = sellersOf(s).length;
  const ceiling = budget ? atCeiling(budget) : false;
  const kind = knowledge ? (s.call?.kind === 'graph-operation' ? 'browse.kind.program' : 'browse.kind.query') : 'catalog.cardtype.text';
  return (
    <Card className={`mkt-mcard${off ? ' off' : ''}`} role="button" tabIndex={0} data-testid={`mkt-card-${s.serviceId}`} data-available={!off}
      data-kind={knowledge ? 'knowledge' : 'model'} onClick={onOpen} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}>
      <h3 title={knowledge ? s.call?.target ?? s.label : s.label} data-copy="_data">{serviceName(s)}</h3>
      <div className="mkt-mhead">
        <span className="mkt-sec mkt-sm" data-copy={kind}>
          {[copy(kind), ...(knowledge ? [] : s.tools === true ? [copy('browse.tools')] : s.tools === false ? [] : [copy('browse.tools.unknown')]), ...(knowledge && s.call ? [s.call.contextGraphId] : []), sellersText(n)].join(', ')}
        </span>
        {!knowledge && <ProvBadge offers={s.offers} />}
      </div>
      <UnitPrice price={s.priceMin} unit={unitOf(s)} fx={fx} from={s.priceMin !== s.priceMax} />
      <div className="mkt-mhead">
        {s.covered && ceiling && (
          <span className="mkt-fork ds-text-warning mkt-sm" data-testid={`mkt-ceiling-${s.serviceId}`} data-copy="browse.ceiling">
            <AlertTriangle size={14} aria-hidden /> {copy('browse.ceiling')}
          </span>
        )}
        {s.covered && !ceiling && (
          <span className="mkt-fork ds-text-success mkt-sm" data-testid={`mkt-covered-${s.serviceId}`} data-copy="catalog.covered">
            <CheckCircle2 size={14} aria-hidden /> {copy('catalog.covered', { trac: fmtTrac(s.covered.left) })}
          </span>
        )}
        {!s.covered && onPlan && <span className="mkt-sec mkt-sm" data-testid={`mkt-onplan-${s.serviceId}`} data-copy="browse.onplan">{copy('browse.onplan')}</span>}
        {!s.covered && !onPlan && (
          <button type="button" className="ds-btn ds-sm" data-testid={`mkt-add-${s.serviceId}`} data-copy="catalog.add" disabled={off} title={off ? copy('catalog.unavailable.all') : undefined}
            onClick={(e) => { e.stopPropagation(); onAdd(); }}>{copy('catalog.add')}</button>
        )}
      </div>
      {off && <div className="mkt-muted mkt-xs" data-copy="catalog.unavailable.all">{copy('catalog.unavailable.all')}</div>}
    </Card>
  );
}
