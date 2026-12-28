// Changes saved to the node config that the running node has not applied:
// the node reads its marketplace config when it starts, so they apply when it
// restarts. Every page says so while the status does. On the fixture node,
// the sample node can be restarted from here.
import React from 'react';
import { Note } from '../../components/ds/Note.js';
import { copy } from '../copy.generated.js';
import { onFixtureNode } from '../api/fixture-mode.js';
import { useStatusStore } from './status.js';

/** Restart the fixture node, simulated, and show the pages as it then answers. */
function restartSampleNode(): void {
  void fetch('/api/__fixture', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ restart: true }) })
    .catch(() => undefined)
    .then(() => window.location.reload());
}

export function RestartNotice(): React.ReactElement | null {
  const needed = useStatusStore((s) => s.status?.restartNeeded === true);
  if (!needed) return null;
  return (
    <Note role="note" data-testid="mkt-restart-needed">
      <span data-copy="restart.needed">{copy('restart.needed')}</span>
      {onFixtureNode() && <button type="button" className="ds-btn ds-sm" data-testid="mkt-restart-sample" data-copy="restart.sample" onClick={restartSampleNode}>{copy('restart.sample')}</button>}
    </Note>
  );
}
