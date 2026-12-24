// A connect of OpenClaw ends in a wait for it to answer. The panel's Connect
// saves 'connecting' and waits in a job that lives in memory, so after a restart
// of the node nobody is left to save how it ended. This module holds that end of
// a connect, and the wait the node takes up again when it starts (issue #282).

import type { DkgConfig } from '../config.js';
import { isPending as isAttachJobPending } from './local-agent-attach-jobs.js';
import { getLocalAgentIntegration, updateLocalAgentIntegration } from './local-agents.js';
import {
  type OpenClawChannelHealthReport,
  cancelPendingLocalAgentAttachJob,
  formatOpenClawUiAttachFailure,
  isOpenClawUiAttachCancelled,
  scheduleOpenClawUiAttachJob,
  transportPatchFromOpenClawTarget,
  waitForOpenClawChatReady,
} from './openclaw.js';
import { daemonState } from './state.js';

/** What a connect saves when its wait for OpenClaw is over. */
export function openClawWaitOutcome(config: DkgConfig, health: OpenClawChannelHealthReport) {
  return {
    transport: transportPatchFromOpenClawTarget(config, health.target),
    runtime: health.ok
      ? { status: 'ready', ready: true, lastError: null }
      // 'connecting' keeps the chat tab in the panel, which then shows the error.
      : { status: 'connecting', ready: false, lastError: health.error ?? null },
  };
}

/** The wait taken up at start-up, while it runs. */
let resumedWait: AbortController | undefined;

/** A new Connect runs the whole setup again, so it takes the place of a wait taken up at start-up. */
export function dropResumedOpenClawWait(): void {
  if (resumedWait && !resumedWait.signal.aborted) cancelPendingLocalAgentAttachJob('openclaw');
  resumedWait = undefined;
}

/**
 * For a node that has just started: when OpenClaw is saved as enabled and still
 * 'connecting', waits for it in the background and saves the outcome. It runs no
 * setup and leaves the OpenClaw gateway and its config alone.
 */
export function resumeOpenClawConnect(
  config: DkgConfig,
  bridgeAuthToken: string | undefined,
  deps: {
    saveConfig: (config: DkgConfig) => Promise<void>;
    log: (message: string) => void;
    onAttachScheduled?: (id: string, job: Promise<void>) => void;
  },
): void {
  const saved = getLocalAgentIntegration(config, 'openclaw');
  if (!saved?.enabled || saved.runtime.status !== 'connecting') return;
  // A Connect that came in since the API opened waits by itself.
  if (isAttachJobPending('openclaw')) return;

  deps.log('OpenClaw was still connecting when the node stopped. Waiting for it to answer.');
  const { controller } = scheduleOpenClawUiAttachJob('openclaw', async (attachJob) => {
    try {
      const health = await waitForOpenClawChatReady(config, bridgeAuthToken, attachJob.controller.signal)
        .catch((err) => ({ ok: false, error: formatOpenClawUiAttachFailure(err) }));
      if (isOpenClawUiAttachCancelled(attachJob) || !getLocalAgentIntegration(config, 'openclaw')?.enabled) {
        deps.log('Stopped waiting for OpenClaw. Nothing was saved.');
        return;
      }
      updateLocalAgentIntegration(config, 'openclaw', openClawWaitOutcome(config, health));
      await deps.saveConfig(config);
      deps.log(health.ok
        ? 'OpenClaw answered and is ready for chat.'
        : 'OpenClaw did not answer in time. The panel shows the reason.');
    } catch (err: any) {
      deps.log(`Could not save how the wait for OpenClaw ended: ${err?.message ?? String(err)}`);
    } finally {
      daemonState.openClawBridgeHealth = null;
      if (resumedWait === attachJob.controller) resumedWait = undefined;
    }
  }, deps.onAttachScheduled);
  resumedWait = controller;
}
