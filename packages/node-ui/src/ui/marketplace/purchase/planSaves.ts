// Plan saves, in the order of their confirmations. A flow's plan save can
// outlive its form: a funding's answer may come back after another flow has
// replaced the one that sent it, and the epoch it funded still wants its plan.
// So saves go out one at a time, and a save from a confirmation older than one
// whose plan the node took is dropped: a late answer never writes an older
// plan over a newer one.
//
// A save whose answer is lost (none came, it cannot be read, or the node
// failed without saying why) may have landed all the same. The plan is read
// back at once: the node holding that plan means it was saved. While it
// cannot be read, the save stays unsettled, and no older save goes until a
// read settles it. A save these pages refused before sending it did nothing.
//
// A save may also add to the running epoch (`addNow`), which the plan does not
// show: that epoch's subscription is read as well, and a lost answer counts as
// saved only when it shows the addition too. Until then, each try of that
// save reads the running epoch first and sends no addition it shows already,
// so one confirmation never pays the running epoch twice. An addition also
// goes with its confirmation's key, the same on every try, and the node sends
// an addition at most once for its key.
import { randomUUID } from '../../lib/randomUUID.js';
import { isMarketplaceError, marketplaceApi } from '../api/client.js';
import { pendingApi } from '../api/pending-client.js';
import { DEFAULT_TOP_UP_LIMIT, type AddNow } from './model.js';
import type { Plan, PlanRequest } from '../api/types.js';

let confirmations = 0;
/** The newest confirmation whose plan the node took. */
let newestSaved = 0;
/** Saves whose answer was lost and whose plan could not be read back since: by confirmation, the plan each sent. */
const unsettled = new Map<number, PlanRequest>();
/** Saves whose addition to the running epoch went out without an answer: their next try reads that epoch first. */
const addMayStand = new Set<number>();
/** By confirmation, the key its addition goes with on every try. */
const addKeys = new Map<number, string>();
/** The saves asked for so far, each after the one before. */
let line: Promise<unknown> = Promise.resolve();

/**
 * Whether a failed save may have landed: no answer, one that cannot be read, or a failure the node does not explain.
 * One these pages refused before sending it did not.
 */
function mayHaveLanded(e: unknown): boolean {
  if (!isMarketplaceError(e)) return true;
  return !e.unsent && (e.status === 0 || e.code === 'UnreadableAnswer' || e.status >= 500);
}

const sameService = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Whether the running epoch shows `addNow`'s addition: a budget for each service it adds, at the plan's value at
 * least, since an addition raises each budget it names to the plan's value (addNowOf). Throws when it cannot be read.
 */
async function addedShows(addNow: AddNow, plan: PlanRequest): Promise<boolean> {
  const running = (await marketplaceApi.subscriptions(addNow.epoch)).subscriptions.find((s) => s.epoch === addNow.epoch);
  return !!running && addNow.services.every((a) => {
    const want = plan.services.find((s) => sameService(s.serviceId, a.serviceId));
    const has = running.budgets.find((b) => sameService(b.serviceId, a.serviceId));
    return !!want && !!has && BigInt(has.value) >= BigInt(want.value);
  });
}

/**
 * A plan's terms, as the node keeps them: each service by id with its class, value, cap and pinned seller; the
 * source; the renewal; the limit on automatic top-ups, which the node shows at its default when a plan has none.
 */
function termsOf(p: PlanRequest | Plan): string {
  const services = p.services
    .map((s) => ({
      serviceId: s.serviceId.toLowerCase(), serviceClass: s.serviceClass, value: BigInt(s.value).toString(),
      maxPricePerUnit: BigInt(s.maxPricePerUnit).toString(), pinnedSeller: s.pinnedSeller ?? null,
    }))
    .sort((a, b) => (a.serviceId < b.serviceId ? -1 : 1));
  const source = p.source.kind === 'account' ? { kind: 'account', accountId: p.source.accountId } : { kind: 'wallet' };
  return JSON.stringify({ services, source, renew: p.renew, renewUntilEpoch: p.renewUntilEpoch ?? null, topUpLimit: p.topUpLimit ?? DEFAULT_TOP_UP_LIMIT });
}

/** The node took the plan of confirmation `ticket`: no older save may go, and no older unsettled one matters. */
function settled(ticket: number): void {
  newestSaved = Math.max(newestSaved, ticket);
  for (const t of unsettled.keys()) if (t <= ticket) unsettled.delete(t);
}

/**
 * Whether a newer save whose answer was lost stands, so that `ticket` would
 * write over it: the plan on the node says. A newer one it shows is settled
 * as saved; those it does not show did not land. Throws when the plan cannot
 * be read: a newer save may stand, so an older one does not go.
 */
async function newerStands(ticket: number): Promise<boolean> {
  const newer = [...unsettled].filter(([t]) => t > ticket).sort(([a], [b]) => b - a);
  if (newer.length === 0) return false;
  const now = await marketplaceApi.plan();
  const shown = now === null ? null : termsOf(now);
  const stands = newer.find(([, plan]) => termsOf(plan) === shown);
  if (stands) {
    settled(stands[0]);
    return true;
  }
  for (const [t] of newer) unsettled.delete(t);
  return false;
}

/** The key the addition of confirmation `ticket` goes with: one of its own, kept for every try of it. */
function addKeyOf(ticket: number): string {
  const key = addKeys.get(ticket) ?? randomUUID();
  addKeys.set(ticket, key);
  return key;
}

/** A confirmation's place in line, taken when Confirm is pressed. */
export function confirmationTicket(): number {
  confirmations += 1;
  return confirmations;
}

/**
 * Save `plan` for the confirmation `ticket`, after every save asked for
 * before it: 'saved', or 'superseded' when a later confirmation's plan stands
 * on the node, which this one would write over. A save the node refused, or
 * these pages did before sending it, or one whose answer was lost and whose
 * plan (or, with `addNow`, whose addition) the node does not show, rejects and
 * leaves the line free for the next; so does an older save while a newer one
 * cannot be settled. The plan always starts at an epoch after the running
 * one, so a plan the node shows holds from `fromEpoch`.
 */
export function savePlanFor(ticket: number, plan: PlanRequest, fromEpoch: number, addNow?: AddNow): Promise<'saved' | 'superseded'> {
  const save = line.then(async () => {
    if (ticket < newestSaved || (await newerStands(ticket))) return 'superseded' as const;
    // An addition that may have landed on a try before is sent again only if the running epoch does not show it.
    const add = addNow && addMayStand.has(ticket) && (await addedShows(addNow, plan)) ? undefined : addNow;
    try {
      // A plan from a named epoch on: the node pays nothing for the running epoch unless `addNow` names it.
      await pendingApi.changePlan({
        plan, fromEpoch, ...(add ? { addNow: { epoch: add.epoch, services: add.services }, idempotencyKey: addKeyOf(ticket) } : {}),
      });
    } catch (e) {
      if (!mayHaveLanded(e)) throw e;
      if (add) addMayStand.add(ticket);
      let shown: Plan | null;
      let added = true;
      try {
        shown = await marketplaceApi.plan();
        // The plan does not show what was added to the running epoch: that epoch's subscription does.
        if (add) added = await addedShows(add, plan);
      } catch {
        // Neither the answer nor the node says: this save may stand.
        unsettled.set(ticket, plan);
        throw e;
      }
      if (shown === null || termsOf(shown) !== termsOf(plan)) throw e;
      if (!added) {
        // The plan stands, so no older save may write over it; the addition did not land, so the save is not done.
        settled(ticket);
        throw e;
      }
    }
    addMayStand.delete(ticket);
    addKeys.delete(ticket);
    settled(ticket);
    return 'saved' as const;
  });
  line = save.catch(() => undefined);
  return save;
}

/** Forget every confirmation and save, as a new page does (tests). */
export function forgetPlanSaves(): void {
  confirmations = 0;
  newestSaved = 0;
  unsettled.clear();
  addMayStand.clear();
  addKeys.clear();
  line = Promise.resolve();
}
