// SPDX-License-Identifier: Apache-2.0
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * First publishes into one Context Graph that arrive together need one registration. The first one
 * registers the graph, and the others wait for it instead of failing on its "already in flight".
 */
export interface RegistrationForPublish {
  readonly contextGraphId: string;
  /** Becomes the graph's curator, so only publishes of the same caller share a registration. */
  readonly callerAgentAddress: string | undefined;
  /** Is a registration running that was not started here, such as the register route's? */
  readonly isRegisteringElsewhere: () => boolean;
  /** Look for the graph's id, and register the graph when it has none. */
  readonly register: () => Promise<void>;
}

interface RunningRegistration {
  readonly caller: string | undefined;
  readonly outcome: Promise<void>;
}

/** How often a registration started elsewhere is checked for its end. */
const ELSEWHERE_POLL_MS = 100;

const runningByOwner = new WeakMap<object, Map<string, RunningRegistration>>();

/**
 * Make sure the graph is registered, with one registration at a time per graph.
 *
 * The same caller takes the running registration's outcome, a failure included and as the same
 * error: starting another one after a failure whose outcome is unknown could pay twice. Another
 * caller waits for the end and then starts over with its own request. An outcome is not kept: the
 * next call after the end starts afresh.
 */
export async function registerOnceForPublish(owner: object, request: RegistrationForPublish): Promise<void> {
  let running = runningByOwner.get(owner);
  if (!running) runningByOwner.set(owner, running = new Map());
  const caller = request.callerAgentAddress?.toLowerCase();
  for (;;) {
    const current = running.get(request.contextGraphId);
    if (!current) break;
    if (current.caller === caller) return await current.outcome;
    await current.outcome.catch(() => undefined);
  }
  const outcome = registerAfterOthers(request).finally(() => running.delete(request.contextGraphId));
  running.set(request.contextGraphId, { caller, outcome });
  return await outcome;
}

/** Register once no registration started elsewhere is running, and start over when one overtook this one. */
async function registerAfterOthers({ isRegisteringElsewhere, register }: RegistrationForPublish): Promise<void> {
  for (;;) {
    while (isRegisteringElsewhere()) await sleep(ELSEWHERE_POLL_MS, undefined, { ref: false });
    try {
      return await register();
    } catch (error) {
      // This call is over, so one that is running now was started elsewhere. Starting over cannot pay
      // twice: `registerContextGraph` sends nothing while the outcome of an earlier transaction is open.
      if (!isRegisteringElsewhere() && !isRefusedAsInFlight(error)) throw error;
      await sleep(ELSEWHERE_POLL_MS, undefined, { ref: false });
    }
  }
}

/** `registerContextGraph` refuses a second call for a graph before it sends anything. */
function isRefusedAsInFlight(error: unknown): boolean {
  return error instanceof Error && error.message.endsWith('registration is already in flight');
}
