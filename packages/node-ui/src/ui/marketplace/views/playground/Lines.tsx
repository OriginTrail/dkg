// Two lines under a Playground answer: why the node's router picked one seller
// and passed over the others, in its own reasons, and a failed call in plain
// words (refused before any seller was called, too busy now, stopped, or of
// an outcome left open).
import React from 'react';
import { copy, type CopyKey } from '../../copy.generated.js';
import type { RouteStep } from '../../api/pending-types.js';
import type { PriceUnit } from '../../amounts.js';
import { priceText } from '../../parts/price.js';
import { sellerLabel } from '../browse/bits.js';
import type { SendError } from './pageKey.js';

const WHY: Record<RouteStep['reason'], CopyKey> = {
  named: 'play.route.named',
  'in-use': 'play.route.inuse',
  preferred: 'play.route.preferred',
  cheapest: 'play.route.cheapest',
  faster: 'play.route.faster',
  only: 'play.route.only',
  'over-cap': 'play.route.overcap',
  'failed-this-epoch': 'play.route.failed',
  'not-answering': 'play.route.down',
  'not-in-sharding-table': 'play.route.table',
  'not-serving': 'play.route.notserving',
  'no-tools': 'play.route.notools',
  demoted: 'play.route.demoted',
  'ranked-lower': 'play.route.lower',
  'not-read': 'play.route.notread',
  'not-named': 'play.route.notnamed',
};

export function RouteLine({ route, unit, names }: { route: RouteStep[] | undefined; unit: PriceUnit; names: ReadonlyMap<number, string | null> }): React.ReactElement | null {
  if (!route || route.length === 0) return null;
  const who = (id: number) => sellerLabel(id, names.get(id));
  const why = (r: RouteStep) => copy(WHY[r.reason], { price: priceText(r.price, unit) });
  const picked = route.filter((r) => r.picked);
  const skipped = route.filter((r) => !r.picked);
  return (
    <div className="mkt-muted mkt-xs" data-testid="mkt-route" data-copy="play.route.picked">
      {[...picked.map((r) => copy('play.route.picked', { seller: who(r.seller), why: why(r) })),
        ...skipped.map((r) => copy('play.route.skipped', { seller: who(r.seller), why: why(r) }))].join(' · ')}
    </div>
  );
}

export function ErrorBubble({ error }: { error: SendError }): React.ReactElement {
  return (
    <div className="mkt-bubble assistant error" role="alert" data-testid="mkt-error-bubble" data-code={error.code} data-outcome={error.outcome}>
      {error.outcome === 'busy' && (
        <span data-copy={error.copyKey}>
          {copy(error.copyKey)}{error.retryAfter != null && <span data-copy="err.retry.after"> · {copy('err.retry.after', { n: error.retryAfter })}</span>}
        </span>
      )}
      {error.outcome === 'uncharged' && <span data-copy="play.error.bubble">{copy('play.error.bubble', { reason: copy(error.copyKey) })}</span>}
      {error.outcome === 'unknown' && <span data-copy="play.error.unknown">{copy('play.error.unknown', { reason: copy(error.copyKey) })}</span>}
    </div>
  );
}
