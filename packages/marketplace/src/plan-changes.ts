// SPDX-License-Identifier: Apache-2.0

/**
 * A plan change (`POST /api/marketplace/plan/changes`): a plan saved from an
 * epoch after the running one, so the renewal job pays nothing for the running
 * epoch, and, only when the request names it, what to add to the running epoch
 * now (`addNow`). The addition is a top-up of the running epoch's subscription,
 * sent before the plan is written, and at most once for its `idempotencyKey`
 * (`Buyer.topUpOnce`). An addition needs a key: one without is refused as
 * `IdempotencyKeyRequired` before anything is sent or written, as a retry
 * without a key could not tell a top-up that landed from a second addition. A
 * top-up that landed cannot be undone, so when the plan then cannot be
 * written, or the top-up's answer cannot be recorded (`TopUpNotRecorded`),
 * the change is refused, retryable, as `PlanNotSaved(epoch, txHash)`: a retry
 * with the same key pays nothing twice.
 * The key stays bound to the epoch its addition went to, after that epoch ends
 * and through restarts: a retry with it in a later epoch, where `current` is
 * another epoch, is refused as a reused key (`IdempotencyKeyReused`), sending
 * and writing nothing. The plan is then saved without `addNow`. A key that a
 * top-up through the top-up route already used is refused the same way: that
 * key ends with its epoch.
 *
 * Once the addition is sent and the plan written, the change is made, and it
 * is answered as made even when reading back the plan and its schedule fails:
 * those parts are then null, for `GET /plan` and `GET /plan/schedule` to read
 * later: a failure would say it was not made. The addition's cost is what its
 * top-up paid, kept with its key (`Buyer.topUpOnceWithCost`): a repeat names
 * the same.
 *
 * A change, a plan put in force at once and the renewal job's ticks go one at
 * a time (`Buyer.planDecision`): no tick comes between the change's addition
 * and its plan being saved, so none adds to the running epoch on the plan the
 * change replaces; and no plan is saved while a change is under way, which
 * would then save its own over it, with the pins it read before.
 *
 * The plan saved keeps the sellers pinned now (`pinnedBefore`), the running
 * epoch's as the plan in force says them: calls before its first epoch are
 * routed by them (`pinnedAt`), so the change moves no call before then to
 * another seller, at another price. It keeps, too, whether a plan saved for
 * later put those pins in force, and from which epoch (`pinnedSince`, from
 * `pinnedSinceAt`). The running epoch's pins as they were, the router keeps
 * the seller it stays with, as before the change. A stored plan that cannot
 * be read pins nothing, and an addition's allowance counts it as none
 * (`readablePlan`): the change replaces it, as it always could.
 *
 * `PUT /api/marketplace/plan` saves a plan with no first epoch (`savePlan`),
 * in force at once, and so are its pins, which move the calls. It waits for a
 * change or a tick under way, and its plan then replaces the change's.
 */
import { subscriptionIdOf } from '@origintrail-official/dkg-chain';
import { MarketplaceRefusal, TopUpNotRecorded, type Buyer } from './buyer.js';
import {
  PlanError, parseEpoch, parsePlan, parseServices, pinnedAt, pinnedSinceAt, readablePlan, type PlannedService, type StandingPlan,
} from './plan.js';
import { scheduleView, type PaySchedule } from './plan-schedule.js';
import { amount, planView } from './views.js';

/** The plan as `GET /plan` answers it. */
export type PlanView = Awaited<ReturnType<typeof planView>>;

/** A plan change as the node reads it from a request. */
export interface PlanChange {
  plan: StandingPlan;
  /** The first epoch the plan funds: one after the running epoch. */
  fromEpoch: number;
  /** What to add to the running epoch now: the epoch the request means, and each service with the value it adds. */
  addNow?: { epoch: number; services: PlannedService[] };
  /** Needed with `addNow`: its top-up is sent at most once for it. */
  idempotencyKey?: string;
}

/** What a change added to the running epoch: its top-up's transaction and cost. */
export interface PlanAddedNow {
  epoch: number;
  /** Null when a repeat of the key found the top-up on chain, its first answer lost. */
  txHash: string | null;
  cost: string;
  costTrac: string;
}

/** `POST /plan/changes`: the plan as saved, with its next renewal, the epoch it starts with, and its schedule. */
export interface PlanChangeAnswer {
  /** Null when the change was made but the plan could not be read back: `GET /plan` reads it. */
  plan: PlanView | null;
  fromEpoch: number;
  /** Null when the change was made but its schedule could not be read: `GET /plan/schedule` reads it. */
  schedule: PaySchedule | null;
  addedNow?: PlanAddedNow;
}

const isObject = (raw: unknown): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null && !Array.isArray(raw);

/** `PlanNotSaved`'s arguments for an addition that went to `epoch`: the epoch, and its transaction when known. */
const addedArgs = (epoch: number, txHash: string | null): string[] => [String(epoch), ...(txHash ? [txHash] : [])];

/** `next`, `current` or an epoch's number, against the running epoch's. */
function epochOf(raw: unknown, running: number, field: string): number {
  try {
    return parseEpoch(raw, running);
  } catch {
    throw new PlanError(`${field} must be next or an epoch number`);
  }
}

/** A plan change from a request's body, its epochs (`next`, `current` or a number) against the running epoch's. */
export function parsePlanChange(raw: unknown, running: number): PlanChange {
  if (!isObject(raw)) throw new PlanError('the body must be a JSON object');
  if (!isObject(raw.plan)) throw new PlanError('plan must be { services, source, renew, renewUntilEpoch }');
  const plan = parsePlan(raw.plan);
  const fromEpoch = epochOf(raw.fromEpoch, running, 'fromEpoch');
  let addNow: PlanChange['addNow'];
  if (raw.addNow !== undefined) {
    if (!isObject(raw.addNow)) throw new PlanError('addNow must be { epoch, services }');
    addNow = { epoch: epochOf(raw.addNow.epoch, running, 'addNow.epoch'), services: parseServices(raw.addNow.services) };
  }
  const key = raw.idempotencyKey;
  if (key !== undefined && (typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(key))) {
    throw new PlanError('idempotencyKey must be 1 to 128 letters, digits or ._:-');
  }
  return { plan, fromEpoch, ...(addNow ? { addNow } : {}), ...(key !== undefined ? { idempotencyKey: key } : {}) };
}

/**
 * Save a plan in force at once (`PUT /api/marketplace/plan`) as one plan decision (`Buyer.planDecision`), once every
 * change and tick before it is done. A change still adding to the running epoch saves its plan first, and this one then
 * replaces it. Saved meanwhile, it would be replaced by the change's, and its pins by those the change read before.
 */
export function savePlan(buyer: Buyer, plan: StandingPlan): Promise<void> {
  return buyer.planDecision(() => buyer.store.writePlan(plan));
}

/**
 * Save a plan from an epoch after the running one, adding to the running epoch first when the request names what.
 * An `addNow` without an `idempotencyKey` is refused (`IdempotencyKeyRequired`), and so are a `fromEpoch` at or before
 * the running epoch (`PlanStartsInRunningEpoch`) and an `addNow` for an epoch that is not the running one
 * (`EpochStarted`), each before anything is sent or written. So is a key whose addition went to an earlier epoch
 * (`IdempotencyKeyReused`). Once an addition went, an answer of its top-up that cannot be recorded, or a plan that
 * cannot be written, is refused, retryable, as `PlanNotSaved`.
 */
export async function changePlan(buyer: Buyer, body: unknown): Promise<PlanChangeAnswer> {
  // One plan decision: no tick of the renewal job comes between the addition and the plan saved.
  const { plan, running, added } = await buyer.planDecision(async () => {
    const { epoch: running } = await buyer.chain.getEpochTimes();
    const change = parsePlanChange(body, running);
    // An addition is paid at once and cannot be undone: only its key lets a retry find it instead of paying it again.
    if (change.addNow && change.idempotencyKey === undefined) throw new MarketplaceRefusal('IdempotencyKeyRequired');
    if (change.fromEpoch <= running) throw new MarketplaceRefusal('PlanStartsInRunningEpoch', [String(change.fromEpoch)]);
    // Read before anything is sent: a failed read sends nothing.
    const stored = await readablePlan(buyer.store);
    const pinnedBefore = pinnedAt(stored, running);
    const pinnedSince = pinnedSinceAt(stored, running);
    let added: { txHash: string | null; cost: bigint } | undefined;
    if (change.addNow) {
      if (change.addNow.epoch !== running) throw new MarketplaceRefusal('EpochStarted', [String(change.addNow.epoch)]);
      const subscriptionId = subscriptionIdOf(buyer.buyerWallet, running);
      // The key outlives the epoch: a retry in a later epoch would name that epoch's subscription, and is refused.
      const sent = await buyer
        .topUpOnceWithCost(subscriptionId, change.addNow.services, change.idempotencyKey!, undefined, { keepAfterEpoch: true })
        .catch((err: unknown) => {
          // It went, and only its answer was not recorded: refused as a plan not saved after it, naming it.
          throw err instanceof TopUpNotRecorded ? new MarketplaceRefusal('PlanNotSaved', addedArgs(running, err.topUp.txHash)) : err;
        });
      // What it paid, kept with the key. A key recorded before keys kept a cost is priced by a dry run of the top-up now.
      added = { txHash: sent.txHash, cost: sent.cost ?? (await buyer.dryRunTopUp(subscriptionId, change.addNow.services)).cost };
    }
    // The running epoch's pins, and since when a plan saved for later put them in force, stay as they were.
    const plan: StandingPlan & { fromEpoch: number } = {
      ...change.plan,
      fromEpoch: change.fromEpoch,
      ...(pinnedBefore.length > 0 ? { pinnedBefore } : {}),
      ...(pinnedSince !== undefined ? { pinnedSince } : {}),
    };
    try {
      await buyer.store.writePlan(plan);
    } catch {
      // What was added stands: the refusal names its transaction, and a retry with its key pays nothing twice.
      throw new MarketplaceRefusal('PlanNotSaved', added ? addedArgs(running, added.txHash) : []);
    }
    return { plan, running, added };
  });
  // The change is made: what was added and the plan saved stand, whatever reading them back now gives.
  const saved = await planView(buyer, plan).catch(() => null);
  const schedule = await scheduleView(buyer, plan).catch(() => null);
  return {
    plan: saved,
    fromEpoch: plan.fromEpoch,
    schedule,
    ...(added ? { addedNow: { epoch: running, txHash: added.txHash, ...amount('cost', added.cost) } } : {}),
  };
}
