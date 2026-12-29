// SPDX-License-Identifier: Apache-2.0
/**
 * Several calls at once through the gateway, against MockChainAdapter with the
 * real seller in the same process:
 *   - as many run together on a budget as set, each with a nonce of its own,
 *     and one access key never takes every place;
 *   - each caller gets the answer to its own request, under that call's id,
 *     whatever the order they are served and answered in;
 *   - whatever the order of reads, answers and landings, the calls sent and
 *     not settled, at the most they may cost, and those settled never pass the
 *     budget's soft ceiling, nor a key's budget over two services;
 *   - a call short only of what the calls running hold waits for them, and one
 *     short without them is refused; a key short of its own money keeps no
 *     place from the other keys meanwhile; and each answer says what the budget
 *     has left by then;
 *   - a call whose client goes away leaves whatever step it waits at, at once,
 *     and holds nothing after;
 *   - one lost answer keeps its reservation, through a restart, while the
 *     calls beside it settle, and a restart with as many calls running as there
 *     can be leaves the seller in routing, with fewer at once after it too;
 *   - a seller whose quote does not say how many it runs gets one at a time,
 *     over every service, also while its quote for another service does; and a
 *     call whose seller changes while it waits is not sent to it as it was, nor
 *     by an older quote's word on how many it runs, nor refused for what it
 *     lacked at an older price.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashServiceRequest, subscriptionIdOf, type SettlementView } from '@origintrail-official/dkg-chain';
import {
  MAX_UNSETTLED_PER_SELLER, requestFromWire, serviceIdOf,
  type Connector, type GatewayAnswer, type QuoteResponse, type ServeRequest, type ServeResponse,
} from '../src/index.js';
import { DEFAULT_LANDING } from '../src/landing.js';
import type { Places } from '../src/places.js';
import { CHAT, MODEL, NODE, SERVICE, body, createGatewayFixture } from './gateway-fixture.js';
import { WAYS, blocksOf, readOnly, type Way } from './block.js';
import { randomOf } from './random.js';

const OTHER_MODEL = 'urn:test:model:gateway-other';
const OTHER_CHAT = { ...CHAT, model: OTHER_MODEL };
/** The most one of these calls may cost, and what each costs. */
const MOST = 620n;
const COST = 120n;

// Each call is on disk before it is sent, and many of them take seconds on a slow one.
vi.setConfig({ testTimeout: 30_000 });
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

let fixture: Awaited<ReturnType<typeof createGatewayFixture>>;
/** The calls on their way, in the order sent: each until it is let go to its seller, or lost. */
let wire: {
  message: ServeRequest; serviceId: string; nonce: bigint; seller: string; pricePerUnit: string; serve(): Promise<unknown>; go(): void; lose(): void;
}[];
/** Every call sent, by seller and nonce, and the most that were on their way at once. */
let sent: string[];
let most: number;

/** Hold every call sent on the wire until the test lets it go. */
function holdCalls(): void {
  const own = fixture;
  own.behavior.carry = (message, serve) => new Promise<ServeResponse>((resolve, reject) => {
    // Left over from a test that failed: not one of the calls of the test that runs now.
    if (fixture !== own) return;
    const { request } = message;
    sent.push(`${request.seller}:${request.nonce}`);
    const leave = () => { wire = wire.filter((c) => c !== call); };
    let served: Promise<ServeResponse> | undefined;
    const call = {
      message, serviceId: request.serviceId, nonce: BigInt(request.nonce), seller: request.seller, pricePerUnit: request.pricePerUnit,
      // The seller serves it, and its answer comes once it is let go.
      serve: () => (served ??= serve()),
      go: () => { leave(); call.serve().then(resolve, reject); },
      // The seller served it, and its answer never came.
      lose: () => { leave(); void call.serve().then(() => reject(new Error('the answer was lost')), reject); },
    };
    wire.push(call);
    most = Math.max(most, wire.length);
  });
}
/** Time for a call that should not be sent to be sent all the same. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
const onWire = (n: number) => until(() => expect(wire).toHaveLength(n));
/**
 * So many calls wait for a place on their budget, and so many for one at their seller; so many for money that calls
 * running hold, of a budget or a key's, and so many in line behind such a call.
 */
const waiting = (onBudget: number, atSeller: number, forMoney = 0, inLine = 0) => until(() => {
  const { turns: { budgets, sellers }, admission: { room } } = fixture.gateway as unknown as {
    turns: Record<'budgets' | 'sellers', Places>; admission: { room: { lines: Places; names: Map<string, { waiting: Set<unknown> }> } };
  };
  const short = [...room.names.values()].reduce((calls, held) => calls + held.waiting.size, 0);
  expect([budgets.waiting, sellers.waiting, short, room.lines.waiting]).toEqual([onBudget, atSeller, forMoney, inLine]);
});
/** Let calls go as they come, until `calls` are answered. */
async function letAllGo(calls: Promise<GatewayAnswer>[]): Promise<GatewayAnswer[]> {
  const timer = setInterval(() => { for (const call of wire) call.go(); }, 1);
  try {
    return await Promise.all(calls);
  } finally {
    clearInterval(timer);
  }
}
const statuses = (answers: GatewayAnswer[]) => answers.map((a) => a.status).sort();
const codes = (answers: GatewayAnswer[]) => answers.map((a) => (a.status === 200 ? 'served' : body(a).error.code)).sort();
const count = (values: unknown[], of: unknown) => values.filter((v) => v === of).length;
const subscriptionId = async () => subscriptionIdOf(NODE.address, (await fixture.chain.getEpochTimes()).epoch);
/** What the calls on the first model's budget may still cost. */
const held = async () => fixture.gateway.heldValue(await subscriptionId(), 0);
const spentOf = async (keyId: string) => BigInt((await fixture.keys.list()).find((k) => k.keyId === keyId)!.spent);

beforeEach(async () => {
  fixture = await createGatewayFixture();
  wire = [];
  sent = [];
  most = 0;
});
afterEach(() => fixture.close());

describe('several calls on one budget', () => {
  it('run together, as many as set, each with a nonce of its own, and settle at what each cost', async () => {
    await fixture.setUp();
    holdCalls();
    const other = await fixture.callerWith(10n ** 30n);
    const mine = [fixture.call(), fixture.call(), fixture.call(), fixture.call()];
    // One key's calls never take the last of the four places, though it is free.
    await waiting(1, 0);
    await onWire(3);
    const theirs = [fixture.gateway.chatCompletion(other, CHAT), fixture.gateway.chatCompletion(other, CHAT)];
    await waiting(2, 0);
    await onWire(4);
    // The one of this key's that waits for a place has its money set aside already. The budget's is for calls sent.
    expect(fixture.keys.reservedOf(fixture.caller.key.keyId)).toBe(4n * MOST);
    expect(await held()).toBe(4n * MOST);

    // The last sent is answered first.
    wire.at(-1)!.go();
    await onWire(4);
    const answers = await letAllGo([...mine, ...theirs]);
    expect(statuses(answers)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(new Set(answers.map((a) => body(a).marketplace.callId)).size).toBe(6);
    expect([sent.length, new Set(sent).size, most]).toEqual([6, 6, 4]);
    expect(await Promise.all([fixture.caller, other].map((c) => spentOf(c.key.keyId)))).toEqual([4n * COST, 2n * COST]);
    expect(fixture.keys.reservedOf(fixture.caller.key.keyId)).toBe(0n);
    expect(await held()).toBe(6n * COST);
  });

  it('get the answer to their own request, under its own id, in whatever order they are served and answered', async () => {
    /** The runs at the seller's backend, by the question each is for, until the test ends them. */
    const runs = new Map<string, () => void>();
    const connector: Connector = {
      kind: 'openai',
      complete: async ({ messages }) => {
        const question = String(messages.at(-1)!.content);
        await new Promise<void>((resolve) => { runs.set(question, resolve); });
        return { content: `the answer to ${question}`, promptTokens: 7, completionTokens: Number(question.at(-1)) };
      },
    };
    await fixture.setUp(undefined, undefined, {
      seller: { services: [{ model: MODEL, serviceId: SERVICE, pricePerUnit: 10n, capacity: null, provenance: 'upstream-claimed', connector }] },
    });
    holdCalls();
    const callers = [fixture.caller, await fixture.callerWith(10n ** 30n)];
    const questions = [1, 2, 3, 4].map((n) => `question ${n}`);
    const answered: number[] = [];
    const calls = questions.map(async (content, i) => {
      const answer = await fixture.gateway.chatCompletion(callers[i % 2]!, { ...CHAT, messages: [{ role: 'user', content }] });
      answered.push(i);
      return answer;
    });
    await onWire(4);
    // Whose call each of them is, by its question. They may be sent in any order, and each once.
    const order = wire.map(({ message }) => questions.indexOf(message.body.messages.at(-1)!.content as string));
    expect([...order].sort()).toEqual([0, 1, 2, 3]);
    // What each caller is to get, by what was sent for it, not by what comes back.
    const sentFor = questions.map((_, i) => wire[order.indexOf(i)]!);
    const domain = (await fixture.chain.getMarketplaceContracts()).requestDomain;
    const own = questions.map((question, i) =>
      [`the answer to ${question}`, 7 + (i + 1), hashServiceRequest(domain, requestFromWire(sentFor[i]!.message.request))]);

    // The seller is done with them in one order, and answers in another. Neither is the one they were sent in.
    const served = sentFor.map((call) => call.serve());
    await until(() => expect(runs.size).toBe(4));
    const [first, second, third, last] = order as [number, number, number, number];
    for (const i of [third, first, last, second]) {
      runs.get(questions[i]!)!();
      await served[i];
    }
    for (const i of [last, second]) {
      sentFor[i]!.go();
      await calls[i];
    }
    expect(answered).toEqual([last, second]);
    // The last two answers come together.
    for (const i of [third, first]) sentFor[i]!.go();
    expect((await Promise.all(calls)).map(body).map((answer) => [answer.choices[0].message.content, answer.usage.total_tokens, answer.marketplace.callId])).toEqual(own);
  });

  it('run one at a time where one is set', async () => {
    await fixture.setUp(undefined, undefined, { turns: { parallelCalls: 1 } });
    holdCalls();
    expect(statuses(await letAllGo([fixture.call(), fixture.call(), fixture.call()]))).toEqual([200, 200, 200]);
    expect(most).toBe(1);
  });

  it('are no more than the seller says it runs, and each service has its own', async () => {
    await fixture.setUp(undefined, [MODEL, OTHER_MODEL], { seller: { parallelCalls: 2 } });
    holdCalls();
    const callers = await Promise.all(['a', 'b', 'c', 'd'].map((label) => fixture.callerWith(10n ** 30n, label)));
    const calls = [CHAT, OTHER_CHAT].flatMap((chat) => callers.map((c) => fixture.gateway.chatCompletion(c, chat)));
    await waiting(0, 4);
    await onWire(4);
    expect(wire.map((c) => c.serviceId).sort()).toEqual([SERVICE, SERVICE, serviceIdOf(OTHER_MODEL), serviceIdOf(OTHER_MODEL)].sort());
    expect(statuses(await letAllGo(calls))).toEqual(Array(8).fill(200));
    expect([new Set(sent).size, most]).toEqual([8, 4]);
  });

  it("leave one of their seller's places to another key, also where it runs fewer at once than their budget does", async () => {
    await fixture.setUp(undefined, undefined, { seller: { parallelCalls: 2 } });
    holdCalls();
    const other = await fixture.callerWith(10n ** 30n);
    const mine = [fixture.call(), fixture.call()];
    // Both have a place on the budget, which runs four. One of them has a place at the seller, whose second is free.
    await waiting(0, 1);
    await onWire(1);
    await settle();
    expect(wire).toHaveLength(1);
    const theirs = fixture.gateway.chatCompletion(other, CHAT);
    await onWire(2);
    await waiting(0, 1);
    const { calls: running } = await fixture.gateway.activity();
    expect(running.map(({ keyId }) => keyId).sort()).toEqual([fixture.caller, other].map(({ key }) => key.keyId).sort());
    expect(statuses(await letAllGo([...mine, theirs]))).toEqual([200, 200, 200]);
  });
});

/**
 * Every read of the chain, and every call at the seller, takes a while: a different while each time, the same for a
 * `seed`. Receipts land meanwhile. The gateway reads its balances one `way`, from endpoints that may be up to two
 * landings behind. Each read goes on at the block it began at.
 */
async function slowed(seed: number, way: Way) {
  const random = randomOf(seed);
  const pause = (below = 4) => new Promise((resolve) => setTimeout(resolve, random(below)));
  const { chain, gatewayChain } = fixture;
  const slow = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    await pause();
    const answer = await read(...args);
    await pause();
    return answer;
  };
  const [blockAt, id] = [blocksOf(chain), await subscriptionId()];
  const blocks: SettlementView[] = [];
  /** The latest block, or one of the two before it. */
  const someBlock = async () => {
    const now = await blockAt(id, fixture.seller.gate.identityId);
    if (blocks.at(-1)?.ancestry!.anchor.number !== now.ancestry!.anchor.number) blocks.push(now);
    return blocks.at(-1 - random(Math.min(3, blocks.length)))!;
  };
  const read = <K extends 'budgetLeft' | 'budgetUsed' | 'nonceWord'>(of: K, block?: SettlementView) =>
    slow(async (...args: Parameters<SettlementView[K]>) => ((block ?? await someBlock())[of] as (...a: typeof args) => Promise<bigint>)(...args));
  readOnly(gatewayChain, way, async () => {
    const block = await someBlock();
    return { ...block, budgetLeft: read('budgetLeft', block), budgetUsed: read('budgetUsed', block), nonceWord: read('nonceWord', block) };
  });
  Object.assign(gatewayChain, { budgetLeft: read('budgetLeft'), nonceWord: read('nonceWord') });
  return { pause };
}

/**
 * What the calls sent may cost as each is sent: every other one the most, until it is answered or, `untilLanded`, the
 * chain has its receipt, then what it cost. The first three run at once, and each takes so long that the next is let in
 * beside those still running.
 */
function exposures(pause: (below?: number) => Promise<unknown>, untilLanded: boolean) {
  /** By nonce: the two services have the same subscription and seller, so no nonce comes twice. */
  const values = new Map<bigint, bigint>();
  let peak = 0n;
  let threeSent!: () => void;
  const three = new Promise<void>((resolve) => { threeSent = resolve; });
  fixture.behavior.carry = async ({ request }, serve) => {
    const nonce = BigInt(request.nonce);
    expect(values.has(nonce)).toBe(false);
    values.set(nonce, BigInt(request.maxValueWei));
    most = Math.max(most, count([...values.values()], MOST));
    if (values.size === 3) threeSent();
    const now = [...values];
    const landed = untilLanded ? await fixture.chain.nonceWord(request.subscriptionId, BigInt(request.seller), 0n) : 0n;
    const exposure = now.reduce((sum, [n, value]) => sum + ((landed >> n) & 1n ? COST : value), 0n);
    if (exposure > peak) peak = exposure;
    await three;
    await pause(160);
    const answer = await serve();
    await pause(40);
    if (answer.ok) values.set(nonce, BigInt(answer.receipt.valueWei));
    return answer;
  };
  return { peak: () => peak };
}

/** Land the seller's receipts, and have the gateway's job look if it `looks`, again and again until `done`. */
async function landMeanwhile(done: Promise<unknown>, pause: (below?: number) => Promise<unknown>, looks = true): Promise<number> {
  let landed = 0;
  let over = false;
  void done.finally(() => { over = true; });
  while (!over) {
    fixture.seller.lander.landNow();
    const report = await fixture.seller.lander.tick();
    if ('sent' in report) landed += report.sent.length;
    if (looks) await fixture.gateway.tick();
    await pause(60);
  }
  return landed;
}

describe('the money of calls at once', () => {
  /** Eight at once on a budget, and a seller that lands a receipt as soon as it has one. */
  const many = { turns: { parallelCalls: 8, waitingPerKey: 40, calls: 40 }, seller: { parallelCalls: 16, landing: { ...DEFAULT_LANDING, completedMarginSeconds: 0 } } };

  /** One less than two calls at the most they may cost beside six settled: it has room for eleven settled and one more. */
  const TIGHT = 2n * MOST + 6n * COST - 1n;

  it.each(WAYS.flatMap((way) => (way === 'by hash' ? [1, 2, 3, 4] : [1, 2]).map((seed) => [way, seed] as const)))('never passes the budget read %s, with reads, answers and landings in any order (%i)', async (way, seed) => {
    // 95% of it is that one.
    const value = 2_063n;
    await fixture.setUp(value, [MODEL], many);
    const { pause } = await slowed(seed, way);
    const { peak } = exposures(pause, true);
    const callers = await Promise.all(['a', 'b', 'c'].map((label) => fixture.callerWith(10n ** 30n, label)));
    const calls = Promise.all(Array.from({ length: 24 }, async (_, i) => {
      await pause();
      return fixture.gateway.chatCompletion(callers[i % 3]!, CHAT);
    }));
    // In every other case no job sees receipts land: the gateway has to look itself where its read does not tell.
    const landed = await landMeanwhile(calls, pause, seed % 2 === 0);
    const answers = codes(await calls);
    expect(landed).toBeGreaterThan(0);
    expect(most).toBeGreaterThanOrEqual(3);
    expect(peak()).toBeLessThanOrEqual(TIGHT);
    // As many are served as fit one after the other: none is refused for what a call beside it only held for a while. One
    // that does not fit is asked to try again where each read is from an older block than one before it.
    expect(count(answers, 'served')).toBe(12);
    expect(count(answers, 'soft_ceiling') + count(answers, 'gateway_busy')).toBe(12);
    fixture.seller.lander.landNow();
    await fixture.seller.lander.tick();
    expect(await fixture.chain.budgetLeft(await subscriptionId(), 0)).toBe(value - 12n * COST);
  });

  it.each([1, 2, 3, 4])("never passes a key's budget, over two services at once (%i)", async (seed) => {
    await fixture.setUp(undefined, [MODEL, OTHER_MODEL], many);
    const { pause } = await slowed(seed, 'by hash');
    const { peak } = exposures(pause, false);
    const caller = await fixture.callerWith(TIGHT);
    const calls = Promise.all(Array.from({ length: 24 }, async (_, i) => {
      await pause();
      return fixture.gateway.chatCompletion(caller, i % 2 ? CHAT : OTHER_CHAT);
    }));
    await landMeanwhile(calls, pause);
    const answers = codes(await calls);
    expect(most).toBe(3);
    expect(peak()).toBeLessThanOrEqual(TIGHT);
    expect([count(answers, 'served'), count(answers, 'key_budget')]).toEqual([12, 12]);
    expect(await spentOf(caller.key.keyId)).toBe(12n * COST);
    expect(fixture.keys.reservedOf(caller.key.keyId)).toBe(0n);
  });

  it('never passes the budget when a receipt lands while a call beside others reads the balance', async () => {
    // 95% of 1,400 is 1,330: two calls at the most they may cost, but not beside a third that cost 120.
    await fixture.setUp(1_400n);
    holdCalls();
    const calls = [fixture.call(), fixture.call()];
    await onWire(2);
    const [first, second] = wire;
    await first!.serve();
    fixture.laterBy(31);
    const { chain, gateway, seller } = fixture;
    const before = await blocksOf(chain)(await subscriptionId(), seller.gate.identityId);
    let landed = 0n;
    vi.spyOn(chain, 'settlementSnapshot').mockImplementationOnce(async () => ({
      ...before,
      // The gateway sees the receipt land before it has the balance, which is from the block before that.
      budgetLeft: async (...budget) => {
        await fixture.landAll();
        await gateway.tick();
        landed = await chain.budgetUsed(...budget);
        return before.budgetLeft(...budget);
      },
    }));
    const third = fixture.call();
    await waiting(0, 0, 1);
    expect([landed, sent.length]).toEqual([COST, 2]);
    // The first answer comes, whosever it is: what that call cost, and the most the other may, still leave too little for a third.
    first!.go();
    expect((await Promise.race(calls)).status).toBe(200);
    await waiting(0, 0, 1);
    expect(sent).toHaveLength(2);
    second!.go();
    expect(statuses(await letAllGo([...calls, third]))).toEqual([200, 200, 200]);
    expect([sent.length, most, await held()]).toEqual([3, 2, 2n * COST]);
  });

  it("never passes a key's budget when calls of two services end in another order than they were sent in", async () => {
    await fixture.setUp(undefined, [MODEL, OTHER_MODEL]);
    holdCalls();
    const caller = await fixture.callerWith(3n * MOST);
    const calls: Promise<GatewayAnswer>[] = [];
    const send = (chat: unknown) => calls.push(fixture.gateway.chatCompletion(caller, chat));
    for (const [i, chat] of [CHAT, OTHER_CHAT, CHAT].entries()) {
      send(chat);
      await onWire(i + 1);
    }
    const [first, second, third] = wire;
    // The key's money is all set aside: a fourth waits until enough of it comes back.
    send(OTHER_CHAT);
    const has = async (reserved: bigint, spent: bigint, running: unknown[], short = 0) => {
      await onWire(Number(reserved));
      await waiting(0, 0, short);
      expect([fixture.keys.reservedOf(caller.key.keyId), await spentOf(caller.key.keyId)]).toEqual([reserved * MOST, spent * COST]);
      expect(wire.slice(0, running.length)).toEqual(running);
      expect(wire).toHaveLength(Number(reserved));
    };
    await has(3n, 0n, [first, second, third], 1);
    third!.go();
    expect((await calls[2]!).status).toBe(200);
    // 500 came back, of the 620 it may cost.
    await has(2n, 1n, [first, second], 1);
    second!.go();
    expect((await calls[1]!).status).toBe(200);
    await has(2n, 2n, [first]);
    expect(wire[1]!.serviceId).toBe(serviceIdOf(OTHER_MODEL));
    expect(statuses(await letAllGo(calls))).toEqual([200, 200, 200, 200]);
    await has(0n, 4n, []);
  });

  it('is waited for by a call short only of what the calls running hold, and one short without them is refused', async () => {
    // 95% of 779 is 740: one call at its most beside one settled.
    await fixture.setUp(779n);
    holdCalls();
    const first = fixture.call();
    await onWire(1);
    // Not even an empty budget has room for so many units: it does not wait.
    expect(await fixture.call({ ...CHAT, max_tokens: 500 })).toMatchObject({ status: 402, body: { error: { code: 'soft_ceiling' }, left: '120' } });
    const second = fixture.call();
    await waiting(0, 0, 1);
    expect(sent).toHaveLength(1);
    wire[0]!.go();
    expect((await first).status).toBe(200);
    await onWire(1);
    const third = fixture.call();
    await waiting(0, 0, 1);
    expect(sent).toHaveLength(2);
    wire[0]!.go();
    expect((await second).status).toBe(200);
    // Both settled at 120, 500 is left: less than the third may cost, with none running that could give some back.
    expect(await third).toMatchObject({ status: 402, body: { error: { code: 'soft_ceiling' }, left: '500' } });
    expect(sent).toHaveLength(2);
    expect(fixture.keys.reservedOf(fixture.caller.key.keyId)).toBe(0n);
  });

  it.each([
    ['one call at a time', { turns: { parallelCalls: 1 } }, false],
    ['the usual number at once, of which its seller runs one', {}, true],
  ])('of a key too short for a second call keeps no place from another key, with %s', async (_what, over, one) => {
    await fixture.setUp(undefined, [MODEL, OTHER_MODEL], over);
    // One of the second model, the one the short key's call waits for with no place there.
    if (one) fixture.behavior.quoted = (quote) => (quote.offers[0]!.serviceId === SERVICE ? quote : { ...quote, offers: quote.offers.map((o) => ({ ...o, parallelCalls: 1 })) });
    holdCalls();
    const [short, other] = [await fixture.callerWith(MOST + COST, 'short'), await fixture.callerWith(10n ** 30n, 'other')];
    const first = fixture.gateway.chatCompletion(short, CHAT);
    await onWire(1);
    // It waits for the first call's money, not for the other model, where nothing runs.
    const second = fixture.gateway.chatCompletion(short, OTHER_CHAT);
    await waiting(0, 0, 1);
    expect(wire).toHaveLength(1);
    const theirs = fixture.gateway.chatCompletion(other, OTHER_CHAT);
    await onWire(2);
    wire[1]!.go();
    expect((await theirs).status).toBe(200);
    expect(wire).toHaveLength(1);
    expect(statuses(await letAllGo([first, second]))).toEqual([200, 200]);
    expect(fixture.keys.reservedOf(short.key.keyId)).toBe(0n);
  });

  it("left is told with each answer as it goes: less what the calls answered cost, and the most every other let in may", async () => {
    await fixture.setUp(1_500n);
    holdCalls();
    const calls = [fixture.call(), fixture.call()];
    await onWire(2);
    // The last sent is answered first, beside one that may still cost 620.
    wire[1]!.go();
    const first = await Promise.race(calls);
    wire[0]!.go();
    const last = (await Promise.all(calls)).find((answer) => answer !== first)!;
    // The last one's own balance was read before the other call was let in: that is counted all the same.
    expect([first, last].map((answer) => body(answer).marketplace.budgetLeft)).toEqual(['760', '1260']);
  });

  it('left is told with a call that landed before its answer came counted once, at what it cost', async () => {
    await fixture.setUp(1_000n);
    holdCalls();
    const first = fixture.call();
    await onWire(1);
    await wire[0]!.serve();
    fixture.laterBy(31);
    await fixture.landAll();
    // The balance the second call reads has the first one's 120 gone, which until its answer counts at 620.
    const second = fixture.call();
    await onWire(2);
    wire[0]!.go();
    expect(body(await first).marketplace.budgetLeft).toBe('260');
    wire[0]!.go();
    expect(body(await second).marketplace.budgetLeft).toBe('760');
  });

  // 950 is room for one call at its most beside two that are settled.
  it.each([
    ["for its key's money", { key: 950n }, 0, [0, 0, 1, 0], 1n],
    ["in line behind one that waits for its key's money", { key: 950n }, 1, [0, 0, 1, 1], 1n],
    ['for a place on the budget', { over: { turns: { parallelCalls: 1 } } }, 0, [1, 0, 0, 0], 1n],
    ['for a place at its seller', { over: { seller: { parallelCalls: 1 } } }, 0, [0, 1, 0, 0], 1n],
    ["for the budget's money", { fund: 1_000n }, 0, [0, 0, 1, 0], 1n],
    ["in line behind one that waits for the budget's money", { fund: 1_000n }, 1, [0, 0, 1, 1], 2n],
  ] as [string, { key?: bigint; fund?: bigint; over?: Parameters<typeof fixture.setUp>[2] }, number, [number, number, number, number], bigint][])(
    'is no longer held or waited for by a call whose client goes away while it waits %s', async (_what, { key, fund, over }, ahead, steps, stillReserve) => {
      await fixture.setUp(fund, [MODEL], over);
      const caller = key === undefined ? fixture.caller : await fixture.callerWith(key);
      const call = (signal?: AbortSignal) => fixture.gateway.chatCompletion(caller, CHAT, { signal });
      holdCalls();
      const calls = [call()];
      await onWire(1);
      if (ahead) {
        calls.push(call());
        await waiting(0, 0, 1);
      }
      const client = new AbortController();
      const leaving = call(client.signal);
      await waiting(...steps);
      client.abort();
      // At once, while the first is still on its way.
      expect(await leaving).toMatchObject({ status: 499, body: { error: { code: 'client_gone' } } });
      expect([wire.length, fixture.keys.reservedOf(caller.key.keyId), (await fixture.ledgerLines('nonce')).length]).toEqual([1, stillReserve * MOST, 1]);
      // The next one takes its turn.
      calls.push(call());
      expect(statuses(await letAllGo(calls))).toEqual(calls.map(() => 200));
      expect([sent.length, new Set(sent).size, fixture.keys.reservedOf(caller.key.keyId)]).toEqual([calls.length, calls.length, 0n]);
    });

  it('is given back by a call whose client goes away while it is let in, whose nonce is then used by none', async () => {
    await fixture.setUp();
    const { ledger } = fixture.keys;
    const client = new AbortController();
    const takeNonce = ledger.takeNonce.bind(ledger);
    vi.spyOn(ledger, 'takeNonce').mockImplementationOnce(async (...args) => {
      client.abort();
      return takeNonce(...args);
    });
    holdCalls();
    expect(await fixture.gateway.chatCompletion(fixture.caller, CHAT, { signal: client.signal })).toMatchObject({ status: 499, body: { error: { code: 'client_gone' } } });
    expect([sent, fixture.keys.reservedOf(fixture.caller.key.keyId), await held()]).toEqual([[], 0n, 0n]);
    expect(statuses(await letAllGo([fixture.call()]))).toEqual([200]);
    expect(sent).toEqual([expect.stringMatching(/:1$/)]);
  });

  it("counts a call running at its most for the ceiling, and not at all for the budget's automatic top-ups", async () => {
    await fixture.setUp();
    holdCalls();
    expect(statuses(await letAllGo([fixture.call()]))).toEqual([200]);
    const running = fixture.call();
    await onWire(1);
    const { epoch } = await fixture.chain.getEpochTimes();
    const { endedCalls } = fixture.gateway;
    expect([fixture.keys.ledger.callsOf(epoch).length, endedCalls.callsOf(epoch).length, endedCalls.unlandedOf(epoch).length]).toEqual([2, 1, 1]);
    expect(await held()).toBe(COST + MOST);
    // Its answer lost, it is a call that ended, at the most it may cost.
    wire[0]!.lose();
    expect((await running).status).toBe(503);
    expect(endedCalls.callsOf(epoch).map((r) => r.state)).toEqual(['held', 'open']);
  });
});

describe('a lost answer among calls at once', () => {
  it('keeps its reservation, of its budget and its key, through a restart, while the calls beside it settle', async () => {
    await fixture.setUp();
    holdCalls();
    const calls = [fixture.call(), fixture.call(), fixture.call()];
    await onWire(3);
    const lost = wire[1]!;
    lost.lose();
    for (const call of wire) call.go();
    const answers = await Promise.all(calls);
    expect(codes(answers)).toEqual(['seller_unreachable', 'served', 'served']);
    const keyId = fixture.caller.key.keyId;
    const holds = async () => [await held(), fixture.keys.reservedOf(keyId), await spentOf(keyId)];
    expect(await holds()).toEqual([MOST + 2n * COST, MOST, 2n * COST]);
    await fixture.restart();
    expect(await holds()).toEqual([MOST + 2n * COST, MOST, 2n * COST]);
    // All three landed: the budget counts them where the chain does, and the key holds the lost one's until its epoch is final.
    fixture.laterBy(31);
    await fixture.landAll();
    await fixture.gateway.tick();
    expect(await holds()).toEqual([0n, MOST, 2n * COST]);
    fixture.behavior.carry = undefined;
    const next = await fixture.call();
    expect(next.status).toBe(200);
    expect((await fixture.ledgerLines('nonce')).map((l) => l.nonce)).toEqual(['0', '1', '2', '3']);
  });

  it('leaves no nonce used twice, and the seller in routing, when a node restarts with as many running as it can', async () => {
    await fixture.setUp(undefined, [MODEL, OTHER_MODEL], { turns: { parallelCalls: 16 }, seller: { parallelCalls: 16 } });
    holdCalls();
    const other = await fixture.callerWith(10n ** 30n);
    const running = [fixture.caller, other].flatMap((c) => [CHAT, OTHER_CHAT].flatMap((chat) => Array.from({ length: 8 }, () => fixture.gateway.chatCompletion(c, chat))));
    // As many as put a seller out where four run at once: this many run at once here in one go.
    await onWire(MAX_UNSETTLED_PER_SELLER);
    // The node stops: what was running counts at the most it may cost, and the counter goes on after the last nonce.
    await fixture.restart();
    expect(fixture.keys.reservedOf(fixture.caller.key.keyId) + fixture.keys.reservedOf(other.key.keyId)).toBe(BigInt(MAX_UNSETTLED_PER_SELLER) * MOST);
    const after = fixture.call();
    await onWire(MAX_UNSETTLED_PER_SELLER + 1);
    expect(statuses(await letAllGo([after]))).toEqual([200]);
    await letAllGo(running);
    expect(new Set(sent).size).toBe(sent.length);
  });

  describe('when a node with as many running as it can restarts with fewer at once', () => {
    /** As many calls as a gateway ever runs, all at one seller. */
    const allRunning = async () => {
      const other = await fixture.callerWith(10n ** 30n);
      const calls = [fixture.caller, other].flatMap((c) => [CHAT, OTHER_CHAT].flatMap((chat) => Array.from({ length: 8 }, () => fixture.gateway.chatCompletion(c, chat))));
      await onWire(wire.length + 32);
      return calls;
    };
    /** The node restarts with one call at once, all of `calls` still hold their most, and the seller gets the next one. */
    const restartsWithOne = async (calls: number) => {
      fixture.gatewayDeps.turns = { parallelCalls: 1 };
      await fixture.restart();
      const id = await subscriptionId();
      expect(fixture.gateway.heldValue(id, 0) + fixture.gateway.heldValue(id, 1)).toBe(BigInt(calls) * MOST);
      const before = wire.length;
      const after = fixture.call();
      await onWire(before + 1);
      expect(statuses(await letAllGo([after]))).toEqual([200]);
    };
    beforeEach(async () => {
      await fixture.setUp(undefined, [MODEL, OTHER_MODEL], { turns: { parallelCalls: 16 }, seller: { parallelCalls: 16 } });
      holdCalls();
    });

    it('the seller stays in routing, however often that ended its calls', async () => {
      const running = await allRunning();
      await fixture.restart();
      running.push(...await allRunning());
      await restartsWithOne(64);
      await letAllGo(running);
    });

    it('the seller stays in routing, though none of them was answered', async () => {
      const running = await allRunning();
      for (const call of wire) call.lose();
      expect(codes(await Promise.all(running))).toEqual(Array(32).fill('seller_unreachable'));
      await restartsWithOne(32);
    });

    it('the seller is out for the epoch where one more was not answered', async () => {
      const running = await allRunning();
      for (const call of wire) call.lose();
      await Promise.all(running);
      // Restarted with as many at once, it takes that one too: 128 may go unanswered then.
      await fixture.restart();
      const last = fixture.call();
      await onWire(1);
      wire[0]!.lose();
      expect(codes([await last])).toEqual(['seller_unreachable']);
      fixture.gatewayDeps.turns = { parallelCalls: 1 };
      await fixture.restart();
      fixture.behavior.carry = undefined;
      const lines = await fixture.ledgerLines('call');
      expect(codes([await fixture.call()])).toEqual(['no_seller']);
      expect(await fixture.ledgerLines('call')).toEqual(lines);
    });
  });
});

describe('a seller that changes, or that says less', () => {
  /** A quote as a seller gives it that does not know of calls at once. */
  const older = (quote: QuoteResponse) => ({ ...quote, offers: quote.offers.map((offer) => ({ ...offer, parallelCalls: undefined })) });

  it('gets one call of the subscription at a time, over every service, when its quote does not say how many it runs', async () => {
    await fixture.setUp(undefined, [MODEL, OTHER_MODEL]);
    fixture.behavior.quoted = older;
    holdCalls();
    const other = await fixture.callerWith(10n ** 30n);
    const calls = [fixture.caller, other].flatMap((c) => [CHAT, OTHER_CHAT, CHAT].map((chat) => fixture.gateway.chatCompletion(c, chat)));
    await waiting(0, 5);
    await onWire(1);
    expect(statuses(await letAllGo(calls))).toEqual(Array(6).fill(200));
    expect([most, new Set(sent).size]).toEqual([1, 6]);
  });

  it('gets a call alone when the quote for its service does not say how many run and another does, and none passes it', async () => {
    // As while it changes release: the quote kept for one model is from after, and the other's from before.
    await fixture.setUp(undefined, [MODEL, OTHER_MODEL]);
    fixture.behavior.quoted = (quote) => (quote.offers[0]!.serviceId === SERVICE ? quote : older(quote));
    holdCalls();
    const other = await fixture.callerWith(10n ** 30n);
    const calls = [fixture.call(), fixture.call()];
    await onWire(2);
    calls.push(fixture.call(OTHER_CHAT));
    await waiting(0, 1);
    // There is a place for this one beside the two that run, but it came after the call that waits for both.
    calls.push(fixture.gateway.chatCompletion(other, CHAT));
    await waiting(0, 2);
    wire[0]!.go();
    expect((await Promise.race(calls)).status).toBe(200);
    expect([wire.length, sent.length]).toEqual([1, 2]);
    wire[0]!.go();
    await until(() => expect(wire.map((c) => c.serviceId)).toEqual([serviceIdOf(OTHER_MODEL)]));
    await settle();
    expect(sent).toHaveLength(3);
    wire[0]!.go();
    await until(() => expect(wire.map((c) => c.serviceId)).toEqual([SERVICE]));
    expect(statuses(await letAllGo(calls))).toEqual(Array(4).fill(200));
  });

  it('gets as many calls at once as it says by then, of those that waited while it said fewer, though no other comes', async () => {
    await fixture.setUp();
    let says = 1;
    fixture.behavior.quoted = (quote) => ({ ...quote, offers: quote.offers.map((o) => ({ ...o, parallelCalls: says })) });
    holdCalls();
    const callers = await Promise.all(['a', 'b', 'c', 'd'].map((label) => fixture.callerWith(10n ** 30n, label)));
    const calls = callers.map((c) => fixture.gateway.chatCompletion(c, CHAT));
    await waiting(0, 3);
    // Not sent yet, the first would start again too, under the new number.
    await onWire(1);
    says = 4;
    fixture.router.requote(fixture.seller.gate.identityId);
    await settle();
    expect(wire).toHaveLength(1);
    wire[0]!.go();
    await onWire(3);
    expect(statuses(await letAllGo(calls))).toEqual(Array(4).fill(200));
    expect(new Set(sent).size).toBe(4);
  });

  it('gets no more calls at once than its newest quote says, when a call that waited comes with an older one', async () => {
    await fixture.setUp();
    let says = 4;
    fixture.behavior.quoted = (quote) => ({ ...quote, offers: quote.offers.map((o) => ({ ...o, parallelCalls: says })) });
    holdCalls();
    const [a, b, c, d, e] = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((label) => fixture.callerWith(10n ** 30n, label)));
    const calls = [];
    for (const [i, caller] of [a!, b!, c!, d!].entries()) {
      calls.push(fixture.gateway.chatCompletion(caller, CHAT));
      await onWire(i + 1);
    }
    const asks = (content: string) => ({ ...CHAT, messages: [{ role: 'user', content }] });
    // One call waits for a place on the budget with the quote of four, and another with the next one, of one.
    calls.push(fixture.gateway.chatCompletion(a!, asks('the second of a')));
    await waiting(1, 0);
    says = 1;
    fixture.router.requote(fixture.seller.gate.identityId);
    calls.push(fixture.gateway.chatCompletion(e!, asks('the first of e')));
    await waiting(2, 0);
    // The place `b` leaves goes to `e`, whose key has none running, and the one `c` leaves to the older quote's call.
    wire[1]!.go();
    await waiting(1, 1);
    wire[1]!.go();
    await waiting(0, 2);
    expect(wire).toHaveLength(2);
    // Once none runs, the seller gets them in the order they got those places.
    wire[0]!.go();
    wire[0]!.go();
    await onWire(1);
    expect(wire[0]!.message.body.messages.at(-1)!.content).toBe('the first of e');
    expect(statuses(await letAllGo(calls))).toEqual(Array(6).fill(200));
  });

  it('is sent no call that waited for it once it stops answering', async () => {
    // 95% of 779 is 740: no room beside the lost call either. The call is told what it lacks first, a seller.
    await fixture.setUp(779n);
    fixture.behavior.quoted = older;
    holdCalls();
    const calls = [fixture.call(), fixture.call()];
    await waiting(0, 1);
    await onWire(1);
    wire[0]!.lose();
    expect(codes(await Promise.all(calls))).toEqual(['no_seller', 'seller_unreachable']);
    expect(sent).toHaveLength(1);
    expect(fixture.keys.reservedOf(fixture.caller.key.keyId)).toBe(MOST);
  });

  it('is sent no call that waited for the budget meanwhile, though there is room for it by then', async () => {
    // 95% of 1,432 is 1,360: a lost call and one more at their most, and one settled.
    await fixture.setUp(1_432n);
    holdCalls();
    const calls = [fixture.call(), fixture.call()];
    await onWire(2);
    const third = fixture.call();
    await waiting(0, 0, 1);
    wire[0]!.lose();
    expect(codes([await Promise.race(calls)])).toEqual(['seller_unreachable']);
    wire[0]!.go();
    expect(codes(await Promise.all(calls))).toEqual(['seller_unreachable', 'served']);
    expect(codes([await third])).toEqual(['no_seller']);
    expect([sent.length, fixture.keys.reservedOf(fixture.caller.key.keyId), await held()]).toEqual([2, MOST, MOST + COST]);
  });

  it.each(['domain', 'nonce'] as const)('is sent no call it leaves another unanswered beside, though that one has its room and waits for its %s', async (what) => {
    await fixture.setUp();
    holdCalls();
    const first = fixture.call();
    await onWire(1);
    let goOn!: () => void;
    const paused = new Promise<void>((resolve) => { goOn = resolve; });
    const steps = { domain: [fixture.gateway, 'domainOf'], nonce: [fixture.keys.ledger, 'takeNonce'] } as const;
    const [owner, step] = steps[what] as unknown as [Record<string, (...args: unknown[]) => Promise<unknown>>, string];
    const real = owner[step]!.bind(owner);
    const asked = vi.spyOn(owner, step).mockImplementationOnce(async (...args) => {
      await paused;
      return real(...args);
    });
    const second = fixture.call();
    await until(() => expect(asked).toHaveBeenCalledOnce());
    wire[0]!.lose();
    expect((await first).status).toBe(503);
    goOn();
    expect(codes(await letAllGo([second]))).toEqual(['no_seller']);
    // Only the call left unanswered still holds money, of its key's budget and of the service's.
    expect([sent.length, fixture.keys.reservedOf(fixture.caller.key.keyId), await held()]).toEqual([1, MOST, MOST]);
  });

  it('is sent a call that waited at the price it asks by then', async () => {
    await fixture.setUp();
    // Its quote says less than it takes, until the first call is refused for it.
    fixture.behavior.quoted = (quote) => older({ ...quote, offers: quote.offers.map((o) => ({ ...o, pricePerUnit: '9' })) });
    holdCalls();
    const calls = [fixture.call(), fixture.call()];
    await waiting(0, 1);
    await onWire(1);
    const refused = wire[0]!;
    fixture.behavior.quoted = undefined;
    refused.go();
    await until(() => expect(wire[0]).toMatchObject({ pricePerUnit: '10' }));
    const [served, other] = (await letAllGo(calls)).sort((a, b) => a.status - b.status);
    expect(refused.pricePerUnit).toBe('9');
    expect(served!.status).toBe(200);
    expect(other).toMatchObject({ status: 502, body: { sellerCode: 'WrongPrice' } });
    expect(sent).toHaveLength(2);
  });

  it('is sent a call though it took longer to find than a quote stands for', async () => {
    const now = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
    await fixture.setUp();
    const { router } = fixture;
    const find = router.offersOf.bind(router);
    const looked = vi.spyOn(router, 'offersOf').mockImplementation(async (epochs) => {
      if (looked.mock.calls.length > 50) throw new Error('looked for again and again');
      ahead += 310_000;
      return find(epochs);
    });
    expect((await fixture.call()).status).toBe(200);
    expect(looked).toHaveBeenCalledOnce();
  });

  it('is sent no call for which its quote never holds: that one is asked to try again, and keeps nothing', async () => {
    await fixture.setUp();
    const { behavior, keys, router, seller } = fixture;
    holdCalls();
    const picked = vi.spyOn(router, 'pickFor');
    // Each quote is dropped before it is here, as by a call that the seller refuses meanwhile.
    behavior.quoted = (quote) => {
      if (picked.mock.calls.length > 50) throw new Error('asked again and again');
      router.requote(seller.gate.identityId);
      return quote;
    };
    expect(await fixture.call()).toMatchObject({ status: 503, headers: { 'Retry-After': '5' }, body: { error: { code: 'gateway_busy' }, serviceId: SERVICE } });
    expect(picked).toHaveBeenCalledTimes(10);
    expect([sent.length, keys.reservedOf(fixture.caller.key.keyId), await held()]).toEqual([0, 0n, 0n]);
    await waiting(0, 0);
    behavior.quoted = undefined;
    expect(statuses(await letAllGo([1, 2, 3, 4].map(() => fixture.call())))).toEqual(Array(4).fill(200));
  });

  describe('is asked for its price again, once that no longer holds, by a call that waits', () => {
    // Its quotes say 20 and it takes 10: a call may cost 1,240 until it refuses one for that, and 620 after.
    const wrongPrice = { status: 502, body: { sellerCode: 'WrongPrice' } };
    const prices = (...of: string[]) => until(() => expect(wire.map((c) => c.pricePerUnit)).toEqual(of));
    const MONEY = ["the budget's", "its key's"] as const;
    /** A caller with room for so much: of the service's budget, under its ceiling, or of its key's. */
    const WHOSE = {
      "the budget's": async (room: bigint) => {
        await fixture.setUp((room * 100n) / 95n);
        return fixture.caller;
      },
      "its key's": async (room: bigint) => {
        await fixture.setUp();
        return fixture.callerWith(room);
      },
    };
    beforeEach(() => {
      fixture.behavior.quoted = (quote) => ({ ...quote, offers: quote.offers.map((o) => ({ ...o, pricePerUnit: '20' })) });
      holdCalls();
    });

    it.each(MONEY)('for %s money, before it is refused for what it lacked at the old one', async (whose) => {
      const caller = await WHOSE[whose](1_900n);
      const calls = [fixture.gateway.chatCompletion(caller, CHAT)];
      await prices('20');
      calls.push(fixture.gateway.chatCompletion(caller, CHAT));
      await waiting(0, 0, 1);
      fixture.behavior.quoted = undefined;
      // Refused, it keeps its 1,240: of the 660 left the other needs 620 by now.
      wire[0]!.go();
      expect(await calls[0]).toMatchObject(wrongPrice);
      await prices('10');
      expect(statuses(await letAllGo(calls))).toEqual([200, 502]);
      expect(sent).toHaveLength(2);
    });

    it.each(MONEY)('for %s money, though calls running still hold what it lacked at the old one', async (whose) => {
      const caller = await WHOSE[whose](3_230n);
      const calls = [1, 2].map(() => fixture.gateway.chatCompletion(caller, CHAT));
      await prices('20', '20');
      const waits = fixture.gateway.chatCompletion(caller, CHAT);
      await waiting(0, 0, 1);
      fixture.behavior.quoted = undefined;
      // Of the 750 left the third needs 620 by now, whatever the second gives back.
      wire[0]!.go();
      await prices('20', '10');
      wire[1]!.go();
      expect((await waits).status).toBe(200);
      expect(await letAllGo(calls)).toMatchObject([wrongPrice, wrongPrice]);
      expect(sent).toHaveLength(3);
    });

    it.each(MONEY)('for %s money, also when it went while the call looked for that', async (whose) => {
      const caller = await WHOSE[whose](700n);
      const { gatewayChain: chain, keys, router, seller } = fixture;
      const quotesAnew = () => {
        fixture.behavior.quoted = undefined;
        router.requote(seller.gate.identityId);
      };
      const [lacking, balance] = [keys.reserveOrLack.bind(keys), chain.settlementSnapshot.bind(chain)];
      if (whose === "its key's") {
        vi.spyOn(keys, 'reserveOrLack').mockImplementationOnce(async (...of) => {
          const lacks = await lacking(...of);
          quotesAnew();
          return lacks;
        });
      } else {
        vi.spyOn(chain, 'settlementSnapshot').mockImplementationOnce(async (...of) => {
          quotesAnew();
          return balance(...of);
        });
      }
      expect(statuses(await letAllGo([fixture.gateway.chatCompletion(caller, CHAT)]))).toEqual([200]);
      expect(sent).toHaveLength(1);
    });

    it.each(MONEY)('for %s money, though the seller has quoted anew the moment after', async (whose) => {
      const caller = await WHOSE[whose](700n);
      fixture.behavior.quoted = undefined;
      const { sellers } = (fixture.gateway as unknown as { turns: Record<'sellers', Places> }).turns;
      const placesAt = fixture.router.placesAt.bind(fixture.router);
      let goes = 0;
      // It looks for its key's money first, and for the budget's once it has its place at the seller.
      vi.spyOn(fixture.router, 'placesAt').mockImplementation((...of) => {
        if (!goes || (whose === "the budget's" && sellers.running === 0)) return placesAt(...of);
        goes--;
        return null;
      });
      // The first leaves 580 of the 700: the second looks for its money too, and is not sent.
      for (const status of [200, 402]) {
        goes = 1;
        expect(statuses(await letAllGo([fixture.gateway.chatCompletion(caller, CHAT)]))).toEqual([status]);
        expect([goes, sent.length]).toEqual([0, 1]);
      }
    });

    it.each(MONEY)('for %s money, and it is told to top up when the new one is no less', async (whose) => {
      const caller = await WHOSE[whose](1_900n);
      const calls = [1, 2].map(() => fixture.gateway.chatCompletion(caller, CHAT));
      await prices('20');
      await waiting(0, 0, 1);
      wire[0]!.go();
      expect(codes(await Promise.all(calls))).toEqual(['seller_refused', whose === "its key's" ? 'key_budget' : 'soft_ceiling'].sort());
      expect(sent).toHaveLength(1);
    });
  });
});
