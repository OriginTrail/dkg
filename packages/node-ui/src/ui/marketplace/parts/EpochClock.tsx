// The section's one epoch clock: the running epoch, when it ends (in UTC,
// the same for every node), the chain, and how far through it is. Every page
// shows it under its title, with a line on what turns over with the epoch.
import React from 'react';
import { Card } from '../../components/ds/Card.js';
import { copy, type CopyKey } from '../copy.generated.js';
import { fmtUtc, relAt, useNow } from '../time.js';
import { useMarketplaceStatus } from './status.js';
import { Fill } from './Item.js';

export function EpochClock({ note = 'clock.note' }: { note?: CopyKey }): React.ReactElement {
  const { status, err } = useMarketplaceStatus();
  const now = useNow();
  if (!status) {
    return (
      <Card className="mkt-clock" data-testid="mkt-epoch-clock" data-state={err ? 'unknown' : 'loading'}>
        <span className="mkt-muted mkt-xs" data-copy={err ? 'clock.unknown' : 'clock.loading'}>{copy(err ? 'clock.unknown' : 'clock.loading')}</span>
      </Card>
    );
  }
  const span = Math.max(1, status.endsAt - status.startsAt);
  const pct = Math.min(100, Math.max(0, Math.round(((now / 1000 - status.startsAt) / span) * 100)));
  return (
    <Card className="mkt-clock" data-testid="mkt-epoch-clock" data-epoch={status.epoch} data-state="ok">
      <span className="mkt-clock-line" data-copy="clock.ends">
        <strong>{copy('clock.epoch', { n: status.epoch })}</strong>{' '}
        {copy('clock.ends', { t: relAt(status.endsAt, now), at: fmtUtc(status.endsAt), chain: status.chain.name })}
      </span>
      <span className="mkt-clockbar" role="img" aria-label={copy('clock.bar', { pct })}><Fill pct={pct} /></span>
      <span className="mkt-muted mkt-xs" data-copy={note}>{copy(note)}</span>
    </Card>
  );
}
