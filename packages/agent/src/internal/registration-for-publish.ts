// SPDX-License-Identifier: Apache-2.0
import { setTimeout as sleep } from 'node:timers/promises';
import { isContextGraphNameHashAmbiguous } from '@origintrail-official/dkg-chain';
import { CG_NOT_REGISTERED_CODE } from '@origintrail-official/dkg-core';
import { ContextGraphNameTakenError, numbersOfName, severalNumbers } from '../context-graph-registered-name.js';

/** The graph's id can't be looked up now, because this node is registering the graph. */
export class ContextGraphRegistrationInFlightError extends Error {
  constructor(contextGraphId: string) {
    super(`Context Graph "${contextGraphId}" registration is in flight; chain binding discovery is suspended`);
  }
}

/**
 * Run a step of a publish that needs the graph's id, before the publish sends anything.
 *
 * While the graph is being registered it is not registered yet. So the step fails with that known
 * error, and the caller goes on as for any unregistered graph: `ensureRegisteredForPublish` waits
 * for the running registration, and then the publish starts again. Never wrap a step after the
 * publish transaction: the caller would send that transaction a second time.
 *
 * A name with several numbers on chain has no number for this node yet, either. Registering takes the
 * one registration that is not retired, after its checks, or refuses and says why.
 */
export async function beforeFirstPublish<T>(
  contextGraphId: string,
  step: () => Promise<T>,
  isBeingRegistered = (error: unknown): boolean => error instanceof ContextGraphRegistrationInFlightError
    || isContextGraphNameHashAmbiguous(error),
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (!isBeingRegistered(error)) throw error;
    throw contextGraphNotRegisteredError(contextGraphId, error);
  }
}

/** The graph's id for the check before a registration: `null` for a name with several, which the registration looks at itself. */
export async function onChainIdBeforeRegistration(lookUp: () => Promise<string | null>): Promise<string | null> {
  try {
    return await lookUp();
  } catch (error) {
    if (!isContextGraphNameHashAmbiguous(error)) throw error;
    return null;
  }
}

/** After "already registered": does the graph have an id now, from a registration that was faster? */
export async function hasOnChainIdNow(contextGraphId: string, lookUp: () => Promise<string | null>): Promise<boolean> {
  try {
    return Boolean(await lookUp());
  } catch (error) {
    if (!isContextGraphNameHashAmbiguous(error)) throw error;
    throw new ContextGraphNameTakenError(
      contextGraphId,
      `this node has it as registered but holds no number for it, and ${severalNumbers(numbersOfName(error))}`,
    );
  }
}

export function contextGraphNotRegisteredError(contextGraphId: string, cause?: unknown): Error {
  const message = isContextGraphNameHashAmbiguous(cause)
    ? `Context graph "${contextGraphId}" is not registered on-chain from this node: its name has more than one number there. ` +
      'Register it on this node first, which uses the one that is not retired.'
    : `Context graph "${contextGraphId}" is not registered on-chain.`;
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code: CG_NOT_REGISTERED_CODE });
}

/** Did `beforeFirstPublish` fail because the graph's name has several numbers on chain? */
export function isNameWithSeveralNumbers(error: unknown): boolean {
  return error instanceof Error && isContextGraphNameHashAmbiguous(error.cause);
}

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
  /** Has a registration been sent, or may have been, whose result this node does not know yet? */
  readonly isOutcomeOpen: () => Promise<boolean>;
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
async function registerAfterOthers({ isRegisteringElsewhere, isOutcomeOpen, register }: RegistrationForPublish): Promise<void> {
  for (;;) {
    while (isRegisteringElsewhere()) await sleep(ELSEWHERE_POLL_MS, undefined, { ref: false });
    try {
      return await register();
    } catch (error) {
      // This call is over, so one that is running now was started elsewhere. Starting over cannot pay
      // twice: `registerContextGraph` sends nothing while the outcome of an earlier transaction is open.
      if (!isRegisteringElsewhere() && !isRefusedAsInFlight(error)) {
        if (await isOutcomeOpen().catch(() => false)) markOutcomeOpen(error);
        throw error;
      }
      await sleep(ELSEWHERE_POLL_MS, undefined, { ref: false });
    }
  }
}

/**
 * A queued publish reads this mark: it waits for the chain's answer instead of ending. The error itself stays as it
 * is, because its code and transaction are what a direct publish answers with.
 */
function markOutcomeOpen(error: unknown): void {
  if (error instanceof Error && Object.isExtensible(error)) {
    Object.defineProperty(error, 'registrationOutcomeOpen', { configurable: true, enumerable: false, value: true });
  }
}

/**
 * Another registration was running when this one looked for the graph's id or began, so nothing was
 * sent. `registerContextGraph` refuses a second call for a graph before it sends anything.
 */
function isRefusedAsInFlight(error: unknown): boolean {
  return error instanceof ContextGraphRegistrationInFlightError
    || (error instanceof Error && error.message.endsWith('registration is already in flight'));
}
