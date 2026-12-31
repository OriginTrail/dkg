// @vitest-environment happy-dom
// Plan saves in confirmation order, run for real with only the node's routes
// stubbed: POST /plan/changes (changePlan), which saves a plan from a named
// epoch on and may add to the running epoch, with a key; GET /plan (plan);
// and the running epoch's subscription (subscriptions).
import './helpers/on-fixture-node.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarketplaceError, marketplaceApi } from '../src/ui/marketplace/api/client.js';
import { pendingApi } from '../src/ui/marketplace/api/pending-client.js';
import type { PlanChangeAnswer, PlanChangeRequest } from '../src/ui/marketplace/api/pending-types.js';
import type { Plan, PlanRequest, SubscriptionsAnswer } from '../src/ui/marketplace/api/types.js';
import type { AddNow } from '../src/ui/marketplace/purchase/model.js';
import { confirmationTicket, forgetPlanSaves, savePlanFor } from '../src/ui/marketplace/purchase/planSaves.js';

const SERVICE = `0x${'14'.repeat(32)}`;
const planOf = (value: string, source: PlanRequest['source'] = { kind: 'wallet' }, renew = true): PlanRequest => ({
  services: [{ serviceId: SERVICE, serviceClass: 'inference', value, maxPricePerUnit: '700000000000' }],
  source, renew, ...(renew ? { renewUntilEpoch: 670 } : {}),
});
/**
 * The plan as the node answers it, with the `…Trac` siblings and the account's discount, and its limit on automatic
 * top-ups, the default for a plan saved without one.
 */
const asNode = (p: PlanRequest): Plan => ({
  services: p.services.map((s) => ({ ...s, valueTrac: '0.0', maxPricePerUnitTrac: '0.0' })),
  source: p.source.kind === 'account' ? { ...p.source, discountBps: 1_000 } : p.source,
  renew: p.renew, ...(p.renewUntilEpoch !== undefined ? { renewUntilEpoch: p.renewUntilEpoch } : {}),
  topUpLimit: p.topUpLimit ?? 1,
});
const offline = () => new MarketplaceError({ status: 0, code: 'Offline', message: 'Failed to fetch', retryable: true });
const refused = () => new MarketplaceError({ status: 400, code: 'InvalidRequest', message: 'bad plan', retryable: false });

const TRAC = 1_000_000_000_000_000_000n;
const RUNNING = 664;
/** What a plan of 2 TRAC adds to a running epoch that holds 1 TRAC of the service. */
const addOne = (): AddNow => ({
  epoch: RUNNING, services: [{ serviceId: SERVICE, serviceClass: 'inference', value: TRAC.toString(), maxPricePerUnit: '700000000000' }], cost: TRAC.toString(),
});

/**
 * The node's plan routes and the running epoch's subscription: each save
 * waits for `settle(i)` (the i-th request) unless `answerAtOnce`; `failReads`
 * reads fail first. `plan` is what the node holds; `running`, the running
 * epoch's budget for the service, which an addition raises; `keys`, the key
 * each request sent, which the node asks for with every addition.
 */
function planNode() {
  const node = {
    plan: null as PlanRequest | null, running: 0n, puts: [] as PlanRequest[], from: [] as number[], adds: [] as Array<PlanChangeRequest['addNow']>,
    keys: [] as Array<string | undefined>, failReads: 0, answerAtOnce: true,
  };
  const requests: PlanChangeRequest[] = [];
  const pending: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
  const land = (r: PlanChangeRequest) => {
    node.plan = r.plan;
    for (const s of r.addNow?.services ?? []) node.running += BigInt(s.value);
  };
  const read = () => {
    if (node.failReads > 0) {
      node.failReads -= 1;
      throw offline();
    }
  };
  vi.spyOn(pendingApi, 'changePlan').mockImplementation((r: PlanChangeRequest) => {
    // As the route: a plan saved without the epoch it starts from is refused.
    if (!Number.isInteger(r.fromEpoch)) return Promise.reject(new MarketplaceError({ status: 400, code: 'InvalidRequest', message: 'fromEpoch is required', retryable: false }));
    // So is an addition without a key: nothing is sent or written.
    if (r.addNow && r.idempotencyKey === undefined) {
      return Promise.reject(new MarketplaceError({ status: 400, code: 'IdempotencyKeyRequired', message: 'IdempotencyKeyRequired()', retryable: false }));
    }
    requests.push(r);
    node.puts.push(r.plan);
    node.from.push(r.fromEpoch);
    node.adds.push(r.addNow);
    node.keys.push(r.idempotencyKey);
    const answer = (): PlanChangeAnswer => {
      land(r);
      return { plan: asNode(r.plan), fromEpoch: r.fromEpoch, schedule: { epoch: RUNNING, renew: r.plan.renew, renewUntilEpoch: r.plan.renewUntilEpoch ?? null, steps: [], sourceHolds: null } };
    };
    if (node.answerAtOnce) return Promise.resolve(answer());
    return new Promise<PlanChangeAnswer>((resolve, reject) => {
      pending.push({ resolve: () => resolve(answer()), reject });
    });
  });
  vi.spyOn(marketplaceApi, 'plan').mockImplementation(async () => {
    read();
    return node.plan && asNode(node.plan);
  });
  vi.spyOn(marketplaceApi, 'subscriptions').mockImplementation(async () => {
    read();
    return { subscriptions: [{ epoch: RUNNING, budgets: [{ serviceId: SERVICE, value: node.running.toString() }] }] } as unknown as SubscriptionsAnswer;
  });
  return {
    node,
    /** Answer the i-th request: it lands; or, with `err`, it fails, landing first when `lands`. */
    settle(i: number, err?: unknown, lands = false) {
      const p = pending[i]!;
      if (!err) { p.resolve(); return; }
      if (lands) land(requests[i]!);
      p.reject(err);
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('marketplace plan saves', () => {
  afterEach(() => {
    forgetPlanSaves();
    vi.restoreAllMocks();
  });

  it('holds a newer confirmation\'s save until the older one settles, and ends on the newer plan', async () => {
    const { node, settle } = planNode();
    node.answerAtOnce = false;
    const a = planOf('1000000000000000000');
    const b = planOf('2000000000000000000', { kind: 'account', accountId: '7' });
    const first = savePlanFor(confirmationTicket(), a, 665);
    const second = savePlanFor(confirmationTicket(), b, 665);
    await tick();
    // A's PUT is out and held: B's waits in line behind it.
    expect(node.puts).toEqual([a]);
    settle(0);
    await expect(first).resolves.toBe('saved');
    await tick();
    expect(node.puts).toEqual([a, b]);
    settle(1);
    await expect(second).resolves.toBe('saved');
    expect(node.plan).toEqual(b);
  });

  it('sends the newer confirmation\'s save when the older one is refused', async () => {
    const { node, settle } = planNode();
    node.answerAtOnce = false;
    const a = planOf('1000000000000000000');
    const b = planOf('2000000000000000000');
    const first = savePlanFor(confirmationTicket(), a, 665);
    const second = savePlanFor(confirmationTicket(), b, 665);
    await tick();
    settle(0, refused());
    await expect(first).rejects.toMatchObject({ code: 'InvalidRequest' });
    await tick();
    expect(node.puts).toEqual([a, b]);
    settle(1);
    await expect(second).resolves.toBe('saved');
    expect(node.plan).toEqual(b);
  });

  it('drops an older confirmation\'s save once a newer one is saved, whichever answer comes first', async () => {
    const { node } = planNode();
    const older = confirmationTicket();
    const newer = confirmationTicket();
    await expect(savePlanFor(newer, planOf('2000000000000000000'), 665)).resolves.toBe('saved');
    await expect(savePlanFor(older, planOf('1000000000000000000'), 665)).resolves.toBe('superseded');
    expect(node.puts).toHaveLength(1);
    expect(node.plan?.services[0].value).toBe('2000000000000000000');
  });

  it('counts a save whose answer was lost as saved when the node holds its plan', async () => {
    const { node, settle } = planNode();
    node.answerAtOnce = false;
    const older = confirmationTicket();
    const newer = confirmationTicket();
    const b = planOf('2000000000000000000', { kind: 'wallet' }, false);
    const save = savePlanFor(newer, b, 665);
    await tick();
    settle(0, offline(), true);
    await expect(save).resolves.toBe('saved');
    node.answerAtOnce = true;
    await expect(savePlanFor(older, planOf('1000000000000000000'), 665)).resolves.toBe('superseded');
    expect(node.puts).toEqual([b]);
    expect(node.plan).toEqual(b);
  });

  it('fails a save that only turns automatic top-ups off when its answer was lost and the plan shows the limit it had', async () => {
    const { node, settle } = planNode();
    node.answerAtOnce = false;
    // Saved without a limit: the node shows its default.
    node.plan = planOf('1000000000000000000');
    const off: PlanRequest = { ...planOf('1000000000000000000'), topUpLimit: 0 };
    const save = savePlanFor(confirmationTicket(), off, 665);
    await tick();
    settle(0, offline());
    await expect(save).rejects.toMatchObject({ code: 'Offline' });
    // The same save, landed: the plan shows it.
    const again = savePlanFor(confirmationTicket(), off, 665);
    await tick();
    settle(1, offline(), true);
    await expect(again).resolves.toBe('saved');
    expect(node.plan).toEqual(off);
  });

  it('holds an older save back while a newer one\'s lost answer cannot be settled, and drops it once the plan shows the newer one', async () => {
    const { node, settle } = planNode();
    node.answerAtOnce = false;
    const older = confirmationTicket();
    const newer = confirmationTicket();
    const b = planOf('2000000000000000000', { kind: 'wallet' }, false);
    const save = savePlanFor(newer, b, 665);
    await tick();
    // B lands, but neither its answer nor a read of the plan comes back.
    node.failReads = 1;
    settle(0, offline(), true);
    await expect(save).rejects.toMatchObject({ code: 'Offline' });
    // A's save comes, and the plan still cannot be read: A does not go.
    node.failReads = 1;
    node.answerAtOnce = true;
    await expect(savePlanFor(older, planOf('1000000000000000000'), 665)).rejects.toMatchObject({ code: 'Offline' });
    expect(node.puts).toEqual([b]);
    // Asked again once the plan can be read, it sees B on the node and goes no further.
    await expect(savePlanFor(older, planOf('1000000000000000000'), 665)).resolves.toBe('superseded');
    expect(node.puts).toEqual([b]);
    expect(node.plan).toEqual(b);
  });

  it('lets an older save go once the plan shows that a newer save whose answer was lost did not land', async () => {
    const { node, settle } = planNode();
    node.answerAtOnce = false;
    const older = confirmationTicket();
    const newer = confirmationTicket();
    const save = savePlanFor(newer, planOf('2000000000000000000'), 665);
    await tick();
    node.failReads = 1;
    settle(0, offline());
    await expect(save).rejects.toMatchObject({ code: 'Offline' });
    node.answerAtOnce = true;
    const a = planOf('1000000000000000000');
    await expect(savePlanFor(older, a, 665)).resolves.toBe('saved');
    expect(node.plan).toEqual(a);
    // The older save goes out from the epoch its confirmation named.
    expect(node.from).toEqual([665, 665]);
  });

  it('fails a save refused before it was sent, though the node already holds that plan', async () => {
    const { node } = planNode();
    const p = planOf((2n * TRAC).toString());
    node.plan = p;
    node.running = TRAC;
    // The client refused it before sending it, as it does a write to a route the node does not have yet.
    vi.mocked(pendingApi.changePlan).mockRejectedValueOnce(new MarketplaceError({
      status: 0, code: 'NeedsNewerNode', message: 'POST /plan/changes needs a newer node', retryable: false, unsent: true,
    }));
    await expect(savePlanFor(confirmationTicket(), p, 665, addOne())).rejects.toMatchObject({ code: 'NeedsNewerNode', unsent: true });
    expect(marketplaceApi.plan).not.toHaveBeenCalled();
    expect(node.running).toBe(TRAC);
  });

  it('counts a lost answer with an addition as saved only when the running epoch shows the addition too', async () => {
    const { node, settle } = planNode();
    node.answerAtOnce = false;
    // The plan asks for 2 TRAC already, and the running epoch holds 1: the save adds 1 TRAC to it now.
    const p = planOf((2n * TRAC).toString());
    node.plan = p;
    node.running = TRAC;
    const ticket = confirmationTicket();
    const first = savePlanFor(ticket, p, 665, addOne());
    await tick();
    // Nothing landed and no answer came: the node shows the same plan, but not the addition.
    settle(0, offline());
    await expect(first).rejects.toMatchObject({ code: 'Offline' });
    expect(node.running).toBe(TRAC);
    // Tried again, the running epoch still lacks it, so it is added, once.
    node.answerAtOnce = true;
    await expect(savePlanFor(ticket, p, 665, addOne())).resolves.toBe('saved');
    expect(node.adds.map((a) => a?.services[0]?.value)).toEqual([TRAC.toString(), TRAC.toString()]);
    expect(node.running).toBe(2n * TRAC);
  });

  it('sends no addition again once the running epoch shows that a try whose answer was lost added it', async () => {
    const { node, settle } = planNode();
    node.answerAtOnce = false;
    const p = planOf((2n * TRAC).toString());
    node.running = TRAC;
    const ticket = confirmationTicket();
    const first = savePlanFor(ticket, p, 665, addOne());
    await tick();
    // The plan and the addition land, but neither the answer nor a read comes back.
    node.failReads = 1;
    settle(0, offline(), true);
    await expect(first).rejects.toMatchObject({ code: 'Offline' });
    // The next try reads the running epoch first: it shows the addition, so only the plan goes out.
    node.answerAtOnce = true;
    await expect(savePlanFor(ticket, p, 665, addOne())).resolves.toBe('saved');
    expect(node.adds).toEqual([expect.objectContaining({ epoch: RUNNING }), undefined]);
    expect(node.running).toBe(2n * TRAC);
  });

  it('sends an addition with a key of its confirmation, the same on every try, and a plan alone with none', async () => {
    const { node, settle } = planNode();
    node.answerAtOnce = false;
    const p = planOf((2n * TRAC).toString());
    node.running = TRAC;
    const ticket = confirmationTicket();
    const first = savePlanFor(ticket, p, 665, addOne());
    await tick();
    // Nothing landed and no answer came: the next try sends the addition again, with the same key.
    settle(0, offline());
    await expect(first).rejects.toMatchObject({ code: 'Offline' });
    node.answerAtOnce = true;
    await expect(savePlanFor(ticket, p, 665, addOne())).resolves.toBe('saved');
    // A later confirmation's addition goes with a key of its own; a plan saved alone goes with none.
    await expect(savePlanFor(confirmationTicket(), planOf((3n * TRAC).toString()), 665, addOne())).resolves.toBe('saved');
    await expect(savePlanFor(confirmationTicket(), planOf((3n * TRAC).toString(), { kind: 'wallet' }, false), 665)).resolves.toBe('saved');
    expect(node.keys).toHaveLength(4);
    const [key, again, next, alone] = node.keys;
    // A key as the node takes one: 1 to 128 letters, digits or ._:-
    expect(key).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
    expect(again).toBe(key);
    expect(next).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
    expect(next).not.toBe(key);
    expect(alone).toBeUndefined();
  });
});
