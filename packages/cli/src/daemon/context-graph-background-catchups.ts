import { ContextGraphCatchupCoordinator } from './context-graph-catchup-coordinator.js';
import { startActivationCatchups, type ActivationCatchupInput } from './context-graph-activation-catchup.js';
import { startContextGraphCatchupProgress } from './context-graph-catchup-progress-sources.js';
import { daemonState } from './state.js';

/** Install the triggers with one owner, which shutdown disposes before jobs drain. */
export function startBackgroundContextGraphCatchups(input: ActivationCatchupInput): () => void {
  daemonState.backgroundCatchups.dispose();
  const owner = new ContextGraphCatchupCoordinator();
  daemonState.backgroundCatchups = owner;
  try {
    owner.retainTrigger(startActivationCatchups(input));
    owner.retainTrigger(startContextGraphCatchupProgress(input.agent));
  } catch (error) {
    owner.dispose();
    throw error;
  }
  return () => owner.dispose();
}
