// A connect of OpenClaw ends in a wait for it to answer. The panel's Connect
// saves 'connecting' and waits in a job that lives in memory, so after a restart
// of the node nobody is left to save how it ended. This module takes that wait up
// again when the node starts (issue #282).

import { loadConfig, type DkgConfig } from '../config.js';
import { inConfigSaveTurn } from '../config-saves.js';
import { isCancelled, scheduleAttachJob } from './local-agent-attach-jobs.js';
import {
  getLocalAgentIntegration,
  hasStoredLocalAgentTransportConfig,
  updateLocalAgentIntegration,
} from './local-agents.js';
import { saveConfigAtomically } from './marketplace-saved-config.js';
import {
  formatOpenClawUiAttachFailure,
  isOpenClawMemorySlotElected,
  openClawWaitOutcome,
  waitForOpenClawChatReady,
} from './openclaw.js';
import { daemonState } from './state.js';

/** Saved when the restart came before the setup had made OpenClaw use the adapter. */
const SETUP_CUT_SHORT = 'The node restarted before OpenClaw was set up. Press Connect again.';

/**
 * Writes the outcome into the config file as it stands now. The node's own copy
 * may be minutes old, and writing it would undo what a command saved meanwhile.
 * False when OpenClaw was disabled or removed there: then nothing is written.
 */
function saveOpenClawEntry(outcome: Record<string, unknown>): Promise<boolean> {
  return inConfigSaveTurn(async () => {
    // A parser's message may quote the file, keys and all, so it stays out of the log.
    const file = await loadConfig().catch(() => {
      throw new Error('the config file cannot be read');
    });
    if (!file.localAgentIntegrations?.openclaw?.enabled) return false;
    updateLocalAgentIntegration(file, 'openclaw', outcome);
    await saveConfigAtomically(file);
    return true;
  });
}

/**
 * For a node that has just started: when OpenClaw is saved as enabled and still
 * 'connecting', waits for it in the background and saves the outcome. It runs no
 * setup and leaves the OpenClaw gateway and its config alone. The wait gives way
 * to a Connect, which runs the whole setup again.
 */
export function resumeOpenClawConnect(
  config: DkgConfig,
  bridgeAuthToken: string | undefined,
  deps: {
    log: (message: string) => void;
    verifyMemorySlot?: () => boolean;
    onAttachScheduled?: (id: string, job: Promise<void>) => void;
  },
): void {
  const saved = getLocalAgentIntegration(config, 'openclaw');
  if (!saved?.enabled || saved.runtime.status !== 'connecting') return;
  const verifyMemorySlot = deps.verifyMemorySlot ?? isOpenClawMemorySlotElected;

  scheduleAttachJob('openclaw', async (attachJob) => {
    try {
      // A bridge from an earlier setup may answer although this one never finished.
      const setUp = verifyMemorySlot();
      deps.log(setUp
        ? 'OpenClaw was still connecting when the node stopped. Waiting for it to answer.'
        : 'OpenClaw was still connecting when the node stopped, and is not set up. Press Connect again.');
      const outcome = setUp
        ? openClawWaitOutcome(config, await waitForOpenClawChatReady(config, bridgeAuthToken, attachJob.controller.signal)
          .catch((err) => ({ ok: false, error: formatOpenClawUiAttachFailure(err) })))
        // As for a Connect that fails: without an address from an earlier setup OpenClaw is
        // off again, and the panel shows the reason beside its Connect button.
        : {
          enabled: hasStoredLocalAgentTransportConfig(saved),
          transport: saved.transport,
          runtime: { status: 'error', ready: false, lastError: SETUP_CUT_SHORT },
        };

      if (isCancelled(attachJob) || !getLocalAgentIntegration(config, 'openclaw')?.enabled) {
        deps.log('Stopped waiting for OpenClaw. Nothing was saved.');
        return;
      }
      const { status } = updateLocalAgentIntegration(config, 'openclaw', outcome);
      if (!await saveOpenClawEntry(outcome)) {
        deps.log('OpenClaw is no longer enabled in the config file, so nothing was saved there.');
      } else if (setUp) {
        deps.log(status === 'ready'
          ? 'OpenClaw answered and is ready for chat.'
          : 'OpenClaw did not answer in time. The panel shows the reason.');
      }
    } catch (err: any) {
      deps.log(`Could not save how the wait for OpenClaw ended: ${err?.message ?? String(err)}`);
    } finally {
      daemonState.openClawBridgeHealth = null;
    }
  }, deps.onAttachScheduled, { yields: true });
}
