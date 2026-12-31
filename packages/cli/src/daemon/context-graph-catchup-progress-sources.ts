// daemon/context-graph-catchup-progress-sources.ts
//
// The daemon's catch-up work as the catch-up progress registry reports it to
// writes that wait for their graph (`context-graph-catchup-progress.ts`):
// catch-up jobs in flight, from the job ledger, the readiness repeats of public
// graphs, and the repeated proof of an empty private graph. The daemon starts
// reporting them when its catch-up runner exists and stops with the catch-up
// triggers at shutdown. The activation catch-up reports its own queue, for as
// long as each one runs (`startActivationCatchups`).

import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { privateEmptyVmRepeatProgress } from '../context-graph-empty-vm-repeat.js';
import { catchupJobInFlightFor } from './catchup-telemetry.js';
import { registerContextGraphCatchupProgress } from './context-graph-catchup-progress.js';
import { readinessRepeatProgress } from './context-graph-readiness-repeat.js';

/**
 * Report catch-up jobs, readiness repeats and, for `agent`, the repeated proof
 * of its empty private graphs; the returned function stops reporting them.
 */
export function startContextGraphCatchupProgress(agent?: DKGAgent): () => void {
  const registered: Array<() => void> = [];
  const stop = () => { for (const unregister of registered.splice(0).reverse()) unregister(); };
  try {
    registered.push(registerContextGraphCatchupProgress({ catchingUp: catchupJobInFlightFor }));
    registered.push(registerContextGraphCatchupProgress(readinessRepeatProgress));
    if (agent !== undefined) registered.push(registerContextGraphCatchupProgress(privateEmptyVmRepeatProgress(agent)));
    return stop;
  } catch (error) {
    // The owner only receives a cleanup function after every registration succeeds.
    stop();
    throw error;
  }
}
