// SPDX-License-Identifier: Apache-2.0
/**
 * A budget near its soft ceiling, between two ticks of the gateway's job, in each way its balance can be read:
 *   - a call that landed counts once: by a block's hash the read shows that itself, and by its number the gateway looks
 *     which of the budget's calls landed before it refuses one, then reads the balance again;
 *   - a call seen to land counts, also where a balance read later is from before it landed;
 *   - a call sent has an answer from the chain behind it, and so has a request to top up: without one, a call that may
 *     fit waits for those that run, or is asked to try again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  ChainRpcTransportError, SettlementChanged, SettlementForked, SettlementUnreadable, signServiceRequest, subscriptionIdOf, type SettlementView,
} from '@origintrail-official/dkg-chain';
import { requestToWire } from '../src/index.js';
import { CHAT, MODEL, NODE, SERVICE, body, createGatewayFixture } from './gateway-fixture.js';
import { WAYS, blocksOf, readOnly, type Way } from './block.js';

const OTHER_CHAT = { ...CHAT, model: 'urn:test:model:gateway-two' };
/** A call that may cost so much. One of `CHAT` may cost 620. Each costs 120. */
const upTo = (most: number) => ({ ...CHAT, max_tokens: (most - 420) / 10 });

// Each call is on disk before it is sent, which takes long on a slow one.
vi.setConfig({ testTimeout: 30_000 });

let fixture: Awaited<ReturnType<typeof createGatewayFixture>>;
let id: string;
let landings: number;
/** What the next reads of a balance answer, before those that answer what it is as they are made. */
let next: Array<() => Promise<SettlementView>>;
/** How many balances were read. */
let reads: number;
/** The chain at the block that is its latest now. */
let blockNow: () => Promise<SettlementView>;

// 1,000 wei for each of two services, the first the one `call()` uses: the soft ceiling is 950.
beforeEach(async () => {
  fixture = await createGatewayFixture();
  await fixture.setUp(1_000n, [MODEL, OTHER_CHAT.model]);
  id = subscriptionIdOf(NODE.address, (await fixture.chain.getEpochTimes()).epoch);
  const blocks = blocksOf(fixture.chain);
  blockNow = () => blocks(id, fixture.seller.gate.identityId);
  [landings, next, reads] = [0, [], 0];
});
afterEach(() => fixture.close());

const call = (chat?: unknown) => fixture.call(chat);
const held = (index = 0) => fixture.gateway.heldValue(id, index);
async function served(...chats: unknown[]): Promise<void> {
  for (const chat of chats) expect((await call(chat)).status).toBe(200);
}
/** What the seller holds lands, all but a call `tooLate` makes, and the gateway's job has not looked since. */
async function land(tooLate = async (): Promise<void> => {}): Promise<void> {
  if (landings > 0) vi.mocked(fixture.chain.getEpochTimes).mockRestore();
  fixture.laterBy(31 * ++landings);
  await tooLate();
  await fixture.landAll();
}
async function twoLanded(): Promise<void> {
  await served(CHAT, CHAT);
  await land();
}
/** A call that the seller serves and will land, while its answer is lost on the way: the gateway has no receipt. */
async function lostCall(): Promise<void> {
  fixture.behavior.tamper = () => ({ ok: false, code: 'EpochEnding', retry: true });
  expect((await call()).status).toBe(502);
  fixture.behavior.tamper = undefined;
}
/** So many calls that another node makes on the first budget and the seller serves: this one knows nothing of them. */
async function servedElsewhere(calls: number): Promise<void> {
  const { chain, gatewayDeps, seller } = fixture;
  const { privateKey } = await gatewayDeps.store.sessionKeyFor(id);
  const { requestDomain } = await chain.getMarketplaceContracts();
  const { now } = await chain.getEpochTimes();
  for (let nonce = 200n; nonce < 200n + BigInt(calls); nonce++) {
    const request = {
      subscriptionId: id, serviceId: SERVICE, seller: seller.gate.identityId, nonce, pricePerUnit: 10n, maxUnits: 43n, maxValueWei: 430n, issuedAt: now, expiry: now + 600,
    };
    const signature = signServiceRequest(privateKey, requestDomain, request);
    expect(await seller.serve({ request: requestToWire(request), signature, body: { messages: CHAT.messages, max_tokens: 1 } }, 'another-node')).toMatchObject({ ok: true });
  }
}
/** The next balance is what it is when it is first asked for, and there once `meanwhile` is done. */
function duringBalanceRead(meanwhile: () => Promise<void>): void {
  next.push(async () => {
    const block = await blockNow();
    let done: Promise<void> | undefined;
    return { ...block, budgetUsed: async (...of) => {
      await (done ??= meanwhile());
      return block.budgetUsed(...of);
    } };
  });
}
/** A call that is on its way until `end` lets it go to the seller. */
async function running(chat?: unknown) {
  const { behavior } = fixture;
  let end!: () => void;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  let answer!: ReturnType<typeof call>;
  await new Promise<void>((sent) => {
    behavior.carry = async (_message, serve) => {
      behavior.carry = undefined;
      sent();
      await ended;
      return serve();
    };
    answer = call(chat);
  });
  return { answer, end };
}
/** The seller's quotes say another price by the time the next call takes its nonce, and that `meanwhile` is done. */
function asksBy(price: bigint, meanwhile: () => void): void {
  const { behavior, keys: { ledger }, router, seller } = fixture;
  const takeNonce = ledger.takeNonce.bind(ledger);
  vi.spyOn(ledger, 'takeNonce').mockImplementationOnce(async (...of) => {
    behavior.quoted = (quote) => ({ ...quote, offers: quote.offers.map((offer) => ({ ...offer, pricePerUnit: `${price}` })) });
    router.requote(seller.gate.identityId);
    meanwhile();
    return takeNonce(...of);
  });
}
/** The first budget has so much more value from now on. */
async function topUp(value: bigint): Promise<void> {
  const { chain } = fixture;
  await chain.approveServiceSubscriptionsWallet(value);
  await chain.topUpFromWallet(id, [{ ...(await chain.getBudgets(id))[0]!, value }], ethers.ZeroHash);
}
const noAnswer = async (): Promise<never> => { throw new ChainRpcTransportError('RPC_TIMEOUT', 'no answer'); };
/** The chain at its latest block now, which does not answer what nonces are used. */
const withoutNonces = async (): Promise<SettlementView> => ({ ...(await blockNow()), nonceWord: noAnswer });
const refused = (left: string) => ({ status: 402, body: { error: { code: 'soft_ceiling' }, serviceId: SERVICE, left, fork: { topUp: true } } });
const busy = { status: 503, headers: { 'Retry-After': '5' }, body: { error: { code: 'gateway_busy' }, serviceId: SERVICE } };

it.each([
  ['by hash', 'alone'], ['by number', 'alone'], ['by hash', 'beside one it could wait for'], ['by number', 'beside one it could wait for'],
] as const)('sends nothing once a budget read %s shows a fork, though the seller is to quote anew by then: %s', async (way, where) => {
  const other = where === 'alone' ? undefined : await running();
  const [lines, reserved] = [await fixture.ledgerLines('call'), fixture.keys.reservedOf(fixture.caller.key.keyId)];
  expect(reserved).toBe(other ? 620n : 0n);
  next = [async () => {
    fixture.router.requote(fixture.seller.gate.identityId);
    throw new SettlementForked('two blocks');
  }];
  readOnly(fixture.gatewayChain, way, () => {
    reads++;
    return (next.shift() ?? blockNow)();
  });
  expect(await call()).toMatchObject(busy);
  // With another route, or once the other ended, it would have been let in by the next read, which shows no fork.
  expect(reads).toBe(1);
  expect(await fixture.ledgerLines('call')).toEqual(lines);
  expect(fixture.keys.reservedOf(fixture.caller.key.keyId)).toBe(reserved);
  other?.end();
  expect((await other?.answer)?.status).toBe(other && 200);
  await served(CHAT);
});

describe.each(WAYS)('a budget read %s', (way) => {
  /** Whether the read itself shows which calls the balance has. */
  const tells = way === 'by hash';
  beforeEach(() => readOnly(fixture.gatewayChain, way, () => {
    reads++;
    return (next.shift() ?? blockNow)();
  }));

  it('counts a call that landed once: the next one that fits goes through, and one that does not is told what is left', async () => {
    await twoLanded();
    // 240 used, and the same 240 still held.
    expect(held()).toBe(240n);
    await served(CHAT);
    // 240 used, 120 held and 620 is over 950.
    expect(await call()).toMatchObject(refused('590'));
    await land();
    // 360 used and nothing held: as much is left.
    expect(await call()).toMatchObject(refused('590'));
  });

  it('is spent as far as its ceiling, though each call lands and none is looked for before one is refused', async () => {
    await topUp(2_000n);
    // 19 at 120 are 2,280, and 620 is over 2,850 beside that. The 19th fits: 2,160 and 620 are 2,780.
    for (let i = 0; i < 19; i++) {
      await served(CHAT);
      await land();
    }
    expect(await call()).toMatchObject(refused('570'));
    expect(await fixture.chain.budgetLeft(id, 0)).toBe(720n);
  });

  it('has the gateway look which calls landed only at the ceiling, and only where it cannot tell whether one counts twice', async () => {
    const nonces = vi.spyOn(fixture.gatewayChain, 'nonceWord');
    const costOf = async (status: number) => {
      nonces.mockClear();
      reads = 0;
      expect((await call()).status).toBe(status);
      return [reads, nonces.mock.calls.length];
    };
    const looked = tells ? [1, 0] : [2, 1];
    // Beside no call of its own, the balance is all it needs.
    expect(await costOf(200)).toEqual([1, 0]);
    await land();
    expect(await costOf(200)).toEqual([1, 0]);
    expect(await costOf(200)).toEqual(looked);
    // Used up, and its caller goes on calling.
    for (let i = 0; i < 2; i++) expect(await costOf(402)).toEqual([1, 0]);
    await land();
    expect(await costOf(402)).toEqual(looked);
    expect(await costOf(402)).toEqual([1, 0]);
  });

  it('is looked at again when one more call lands before it is read again', async () => {
    await served(CHAT, CHAT);
    await land(() => served(CHAT));
    reads = 0;
    next = [blockNow, async () => {
      await land();
      return blockNow();
    }];
    // By a block's hash, 240 used and 120 held leave the 590 it may cost. Otherwise the look after the first read shows
    // that two landed, and the one after the second that the third did.
    await served(upTo(590));
    expect([reads, next.length]).toEqual(tells ? [1, 1] : [3, 0]);
  });

  it('sends nothing and asks for another try when the chain does not answer', async () => {
    await twoLanded();
    const states = async () => (await fixture.ledgerLines('call')).map((r) => r.state);
    const sent = await states();
    // Each time the key gets back at once what it had set aside.
    const refused = async () => expect([await call(), fixture.keys.reservedOf(fixture.caller.key.keyId)]).toMatchObject([busy, 0n]);
    // The balance, which is asked for by hash once more.
    next.push(...(tells ? [noAnswer, noAnswer] : [noAnswer]));
    await refused();
    if (!tells) {
      // Which calls landed, and the balance after that.
      vi.spyOn(fixture.gatewayChain, 'nonceWord').mockImplementationOnce(noAnswer);
      await refused();
      next.push(blockNow, noAnswer);
      await refused();
    }
    // Which calls the balance has, those seen to land among them.
    await fixture.gateway.tick();
    next.push(withoutNonces);
    await refused();
    expect(await states()).toEqual(sent);
    await served(CHAT);
  });

  it('is read again, and no other try asked for, when the chain does not answer and the seller is to quote anew by then', async () => {
    next = [() => {
      fixture.router.requote(fixture.seller.gate.identityId);
      return noAnswer();
    }, ...(tells ? [noAnswer] : [])];
    const failing = next.length;
    await served(CHAT);
    expect(reads).toBe(failing + 1);
  });

  it('has a call wait for one that runs, though the chain does not answer which calls landed', async () => {
    await served(CHAT);
    await land();
    vi.spyOn(fixture.gatewayChain, 'nonceWord').mockImplementation(noAnswer);
    reads = 0;
    next = [withoutNonces, withoutNonces, withoutNonces];
    const first = await running();
    const second = call(upTo(590));
    await vi.waitFor(() => expect(reads).toBe(2), { timeout: 20_000 });
    first.end();
    // 120 used, the same 120 still held, 120 for the first: beside 360, 590 is all there is under 950.
    expect([(await first.answer).status, (await second).status, next.length]).toEqual([200, 200, 0]);
  });

  it('sends nothing and asks for another try when the chain no longer answers once a call that was waited for has ended', async () => {
    const first = await running(upTo(430));
    reads = 0;
    const second = call(upTo(600));
    // 520 is left beside the first, which may give back 430.
    await vi.waitFor(() => expect(reads).toBe(1), { timeout: 20_000 });
    next.push(...(tells ? [noAnswer, noAnswer] : [noAnswer]));
    first.end();
    expect((await first.answer).status).toBe(200);
    // It is not refused for good by what was left before that.
    expect([await second, fixture.keys.reservedOf(fixture.caller.key.keyId), next]).toMatchObject([busy, 0n, []]);
    expect((await fixture.ledgerLines('call')).filter(({ state }) => state === 'open')).toHaveLength(1);
    await served(upTo(600));
  });

  it('counts a call that the job sees land while the balance is read', async () => {
    await twoLanded();
    // The balance has the two calls, and by the time it is there they have left the held value.
    duringBalanceRead(() => fixture.gateway.tick());
    await served(CHAT);
    // The balance does not have the third yet, and by the time it is there the third has left the held value.
    duringBalanceRead(async () => {
      await land();
      await fixture.gateway.tick();
    });
    expect(await call()).toMatchObject(refused('590'));
    expect(held()).toBe(0n);
  });

  it('counts a call whose receipt never came when the job sees it land while the balance is read', async () => {
    await twoLanded();
    await fixture.gateway.look();
    await lostCall();
    duringBalanceRead(async () => {
      await land();
      await fixture.gateway.tick();
    });
    // 240 used by the balance as it was first read, and up to 620 for the lost call. The next shows what it really cost.
    expect(await call()).toMatchObject(refused('590'));
    expect(held()).toBe(0n);
    expect(await call()).toMatchObject(refused('590'));
  });

  it('counts a call it has just seen land when the balance is then read a block behind', async () => {
    await twoLanded();
    await served(CHAT);
    const behind = await blockNow();
    await land();
    next = [blockNow, async () => behind];
    // 240 used and 620 would fit: the third call has left the held value, and this balance does not have it.
    expect(await call()).toMatchObject(refused('590'));
    expect(next).toHaveLength(tells ? 1 : 0);
  });

  it('counts a lost call it has just seen land when the balance is then read a block behind', async () => {
    const behind = await blockNow();
    await lostCall();
    await land();
    expect(held()).toBe(620n);
    next = [blockNow, async () => behind];
    // 120 used and 840 is over 950. By a block's number, one more read is as late as the first.
    expect(await call(upTo(840))).toMatchObject(refused('830'));
    expect(next).toHaveLength(tells ? 1 : 0);
  });

  it.each([['the call before', false], ['the job', true]])('counts the calls that landed when a later call reads an older balance, after %s looked', async (_who, job) => {
    const older = await blockNow();
    await twoLanded();
    if (job) await fixture.gateway.tick();
    await served(CHAT);
    next = [async () => older];
    // 240 used, 120 held and 620 is over 950: this balance has none of the 240.
    expect(await call()).toMatchObject(refused('590'));
    expect(next).toEqual([]);
  });

  it('keeps back what another node used when a later call reads a balance without the last call that landed', async () => {
    await servedElsewhere(2);
    await land();
    const older = await blockNow();
    await served(CHAT);
    await land();
    await fixture.gateway.tick();
    next = [async () => older];
    // 240 used by the other node, and 120 by this one's call, which this balance does not have: 620 is over 950.
    expect(await call()).toMatchObject(refused('590'));
    expect(next).toEqual([]);
  });

  it('counts a lost call that landed when a later call reads an older balance', async () => {
    const older = await blockNow();
    await lostCall();
    await land();
    await fixture.gateway.tick();
    next = [async () => older];
    // Up to 620 for the lost call: this balance has none of it.
    expect(await call()).toMatchObject(refused('330'));
    expect(next).toEqual([]);
  });

  describe('and once more for the same call, by an endpoint that is behind', () => {
    /** The chain before anything landed, and before a top-up. */
    let before: () => Promise<SettlementView>;
    beforeEach(async () => {
      const block = await blockNow();
      before = async () => block;
    });

    it('keeps what another node used, after a look which calls landed', async () => {
      await served(CHAT);
      await servedElsewhere(4);
      await land();
      next = [blockNow, before];
      // 600 used and 620 is over 950. The older balance has none of the 600.
      expect(await call()).toMatchObject(refused('350'));
      expect(next).toHaveLength(tells ? 1 : 0);
    });

    it('keeps what another node used, after a call of its own was seen to land', async () => {
      await served(CHAT);
      await servedElsewhere(4);
      await land();
      duringBalanceRead(() => fixture.gateway.tick());
      next.push(before);
      expect(await call()).toMatchObject(refused('350'));
      expect(next).toEqual([]);
    });

    it('keeps what another node used, after a wait for a call that ran', async () => {
      await servedElsewhere(3);
      await land();
      const first = await running(upTo(430));
      reads = 0;
      const second = call(upTo(480));
      await vi.waitFor(() => expect(reads).toBe(1), { timeout: 20_000 });
      next = [before];
      first.end();
      expect((await first.answer).status).toBe(200);
      // 360 used and 120 for the first: 480 is over 950 beside that.
      expect(await second).toMatchObject(refused('470'));
      expect(next).toEqual([]);
    });

    it('keeps what another node used, when the call starts again as its seller asks more by now', async () => {
      await servedElsewhere(3);
      await land();
      asksBy(15n, () => { next = [before]; });
      // 360 used and 480 is under 950, but at the new price it may cost 720.
      expect(await call(upTo(480))).toMatchObject(refused('590'));
      expect(next).toEqual([]);
    });

    it('asks for another try when every endpoint stays behind', async () => {
      await served(CHAT);
      await servedElsewhere(4);
      await land();
      duringBalanceRead(() => fixture.gateway.tick());
      next.push(before, before);
      expect(await call()).toMatchObject(busy);
      expect(next).toEqual([]);
      expect(await call()).toMatchObject(refused('350'));
    });

    it('asks for no top-up, as it may just have had one', async () => {
      await topUp(500n);
      next = [before, before, before];
      // Up to 1,425 of the 1,500 it has by now, and up to 950 of the 1,000 it had before.
      expect(await call(upTo(1_000))).toMatchObject(busy);
      // What fits in the older balance is sent by it.
      [next, reads] = [[before], 0];
      await served(CHAT);
      expect(reads).toBe(1);
      next = [before];
      await served(upTo(1_000));
      expect(next).toEqual([]);
    });
  });

  it('sends a call when it is topped up between the reads of its value and of its balance', async () => {
    await twoLanded();
    await served(CHAT);
    await land();
    expect(await call()).toMatchObject(refused('590'));
    const before = await fixture.chain.getBudgets(id);
    await topUp(1_000n);
    vi.spyOn(fixture.chain, 'getBudgets').mockResolvedValueOnce(before);
    await served(CHAT);
  });

  it('keeps back its share of a top-up made since its value was read, though another node used more than that', async () => {
    const before = await fixture.chain.getBudgets(id);
    await topUp(500n);
    await servedElsewhere(5);
    await land();
    // Of 1,500, 600 are used and 75 stay: 825. The 900 left are less than the 1,000 it had when its value was read.
    const budgets = vi.spyOn(fixture.chain, 'getBudgets').mockResolvedValueOnce(before);
    expect(await call(upTo(830))).toMatchObject(refused('825'));
    budgets.mockResolvedValueOnce(before);
    await served(upTo(820));
  });

  it('has the calls on it looked for, whatever was seen to land on another', async () => {
    await twoLanded();
    await fixture.gateway.tick();
    await served(OTHER_CHAT, OTHER_CHAT);
    await land();
    // 240 used of the other budget too, and the same 240 still held.
    await served(OTHER_CHAT);
  });

  it('has only the calls on it looked for, which is no look for the job', async () => {
    const { gateway, gatewayChain, keys } = fixture;
    let looked = false;
    void gateway.looked.then(() => { looked = true; });
    // A call on the other budget, with its nonce in a word of its own.
    vi.spyOn(keys.ledger, 'takeNonce').mockResolvedValueOnce(300n);
    await served(OTHER_CHAT);
    await twoLanded();
    const nonces = vi.spyOn(gatewayChain, 'nonceWord');
    const words = () => nonces.mock.calls.map(([, , word]) => word);
    await served(CHAT);
    expect(words()).toEqual(tells ? [] : [0n]);
    expect([held(0), held(1), looked]).toEqual([tells ? 360n : 120n, 120n, false]);
    // The job looks at all of them.
    nonces.mockClear();
    await gateway.tick();
    expect(new Set(words())).toEqual(new Set([0n, 1n]));
    expect(held(1)).toBe(0n);
    await gateway.looked;
  });

  it('counts a call that has not landed when the others are seen to land', async () => {
    await served(CHAT, CHAT);
    await land(() => served(CHAT));
    expect(held()).toBe(360n);
    // 240 used, 120 held and 620 is over 950.
    expect(await call()).toMatchObject(refused('590'));
    expect(held()).toBe(tells ? 360n : 120n);
  });
});

it.each([['by hash', 0], ['by number', 1]] as const)('is read once for each call refused beside one that was never answered, read %s, with so many looks: %i', async (way, looks) => {
  readOnly(fixture.gatewayChain, way, () => {
    reads++;
    return blockNow();
  });
  // Without its receipt, what the lost call cost may as well be another's that landed, where the read does not tell. A
  // look that changes nothing asks for no other read.
  await lostCall();
  await land();
  await fixture.gateway.tick();
  await served(CHAT, CHAT);
  const nonces = vi.spyOn(fixture.gatewayChain, 'nonceWord');
  reads = 0;
  for (let i = 1; i < 3; i++) {
    expect(await call()).toMatchObject(refused('590'));
    expect([reads, nonces.mock.calls.length]).toEqual([i, i * looks]);
  }
});

describe('a budget of which a look read what was used before it failed', () => {
  const changed = async (): Promise<never> => { throw new SettlementChanged('another block by now'); };
  /** The chain before another node's 240 landed, which the looks after a failed one are at. */
  let older: () => Promise<SettlementView>;
  /** Such a look, and the one after it, which is at that block. */
  let failing: (how: Partial<SettlementView>) => typeof next;
  beforeEach(async () => {
    const block = await blockNow();
    older = async () => block;
    failing = (how) => [async () => ({ ...(await blockNow()), ...how }), older];
    await servedElsewhere(2);
    await land();
    // Its nonce is asked for in each look, and not used in any.
    await served(CHAT);
  });

  it.each<[string, Partial<SettlementView>]>([
    ['its block was not confirmed', { verifyCanonical: noAnswer }],
    ['its block was replaced', { verifyCanonical: changed }],
    ['a nonce showed that its block was replaced', { nonceWord: changed }],
    ['what was left there did not come', { budgetLeft: noAnswer }],
  ])('has no more left than that shows, though an older block has it: %s', async (_how, how) => {
    readOnly(fixture.gatewayChain, 'by hash', () => (next.shift() ?? blockNow)());
    // 240 used and 120 on its way: 600 is over 950. It is read three times, for a block that is as late.
    next = Array(3).fill(failing(how)).flat();
    expect(await call(upTo(600))).toMatchObject(busy);
    expect(next).toEqual([]);
    next = failing(how);
    expect(await call(upTo(600))).toMatchObject(refused('590'));
    next = failing(how);
    await served(upTo(590));
    expect(next).toEqual([]);
  });

  it.each<[string, Partial<SettlementView>]>([
    ['its block was not confirmed', { verifyCanonical: noAnswer }], ['what was left there did not come', { budgetLeft: noAnswer }],
  ])('has no more left than that where the older block is then read by its number: %s', async (_how, how) => {
    const [atNewest, atOlder] = failing(how);
    vi.spyOn(fixture.gatewayChain, 'settlementSnapshot').mockImplementation(async (look = 'newest') => {
      if (look === 'older') throw new SettlementUnreadable('this kind of read is not supported', 'unsupported');
      return (look === 'newest' ? atNewest! : atOlder!)();
    });
    expect(await call(upTo(600))).toMatchObject(busy);
    await served(upTo(590));
  });

  it('is never asked what is left there where it did not tell that: no later look could go by it', async () => {
    readOnly(fixture.gatewayChain, 'by hash', () => (next.shift() ?? blockNow)());
    const budgetLeft = vi.fn(noAnswer);
    next = failing({ budgetUsed: noAnswer, budgetLeft });
    await served(upTo(600));
    expect([next, budgetLeft.mock.calls]).toEqual([[], []]);
  });
});

describe('reads by number that do not add up', () => {
  /** The next call reads a balance that has so much left and so much used, three times where that is less than was known, and those after it what it is. */
  function reading(left: bigint, used: bigint, way: Way = 'by number'): void {
    next = Array(3).fill(async () => ({ ...(await blockNow()), budgetLeft: async () => left, budgetUsed: async () => used }));
    readOnly(fixture.gatewayChain, way, () => (next.shift() ?? blockNow)());
  }

  it("count the most that may be used, as another node's calls may have", async () => {
    await twoLanded();
    await fixture.gateway.tick();
    // Of the 1,000, 420 are gone for the one endpoint, and 240 used for the other.
    reading(580n, 240n);
    expect(await call()).toMatchObject(busy);
    reading(580n, 240n);
    await served(upTo(530));
  });

  it('ask for no top-up, as they may be from before one', async () => {
    await twoLanded();
    await fixture.gateway.tick();
    await topUp(2_000n);
    reading(760n, 240n);
    expect(await call(upTo(720))).toMatchObject(busy);
    // 240 used and 120 for this one.
    expect(body(await call()).marketplace?.budgetLeft).toBe('2640');
  });

  it.each([
    ['1,000', 0n, 500n, 450],
    ['1,500, 500 of them a top-up', 500n, 1_000n, 920],
  ] as const)("keep the ceiling's margin whole, where the 500 that another node used are gone from what is left, but not in what was used, of %s", async (_funded, more, left, fits) => {
    if (more > 0n) await topUp(more);
    await fixture.gateway.tick();
    const lines = await fixture.ledgerLines('call');
    reading(left, 0n);
    expect(await call(upTo(fits + 10))).toMatchObject(busy);
    expect(await fixture.ledgerLines('call')).toEqual(lines);
    reading(left, 0n);
    await served(upTo(fits));
  });

  it("keep that margin whole also where what was used lacks this node's own calls", async () => {
    await servedElsewhere(2);
    await land();
    const { budgetUsed } = await blockNow();
    await served(upTo(530), upTo(430));
    await land();
    await fixture.gateway.tick();
    // Another node used 240, and then this one 240. What was used is from between the two, what is left from after both.
    readOnly(fixture.gatewayChain, 'by number', async () => ({ ...(await blockNow()), budgetUsed }));
    expect(await call(upTo(480))).toMatchObject(busy);
    await served(upTo(470));
  });

  it('are the only ones for which the margin is of more than the block read has', async () => {
    await topUp(500n);
    await fixture.gateway.tick();
    // By hash, of a block from before the top-up: 95% of the 1,000 that it has.
    reading(1_000n, 0n, 'by hash');
    expect(await call(upTo(960))).toMatchObject(busy);
    reading(1_000n, 0n, 'by hash');
    await served(upTo(950));
  });

  it('count as no more than the budget was funded with', async () => {
    await servedElsewhere(4);
    await land();
    const lines = await fixture.ledgerLines('call');
    // What is left is from before the 480 that another node used: together they are no top-up to 1,480.
    reading(1_000n, 480n);
    expect(await call()).toMatchObject(busy);
    expect(await fixture.ledgerLines('call')).toEqual(lines);
    reading(1_000n, 480n);
    await served(upTo(470));
    // Nor are they where it is topped up meanwhile, and to more than that.
    const before = await fixture.chain.getBudgets(id);
    await topUp(600n);
    vi.spyOn(fixture.chain, 'getBudgets').mockResolvedValueOnce(before);
    reading(1_600n, 480n);
    expect(await call(upTo(950))).toMatchObject(busy);
  });
});

it('counts what its own calls cost that it finds landed by number, though the balance is from before them', async () => {
  await servedElsewhere(1);
  await land();
  const older = await blockNow();
  await twoLanded();
  await fixture.gateway.tick();
  readOnly(fixture.gatewayChain, 'by number', async () => ({ ...(await blockNow()), budgetLeft: older.budgetLeft, budgetUsed: older.budgetUsed }));
  // 120 used by that balance, which has none of its own calls' 240.
  expect(await call(upTo(720))).toMatchObject(refused('710'));
});

it('counts a lost call at its most by a balance by number that lacks it, whatever its nonce says', async () => {
  await topUp(500n);
  await servedElsewhere(1);
  await land();
  const older = await blockNow();
  await lostCall();
  await land();
  const lines = await fixture.ledgerLines('call');
  // Its nonce is used where that is asked for beside the balance, and not yet where the gateway looks which calls landed.
  readOnly(fixture.gatewayChain, 'by number', async () => ({ ...(await blockNow()), budgetLeft: older.budgetLeft, budgetUsed: older.budgetUsed }));
  vi.spyOn(fixture.gatewayChain, 'nonceWord').mockResolvedValue(0n);
  // 120 used and up to 620 for the lost call, of 1,500: 690 is over 1,425.
  expect(await call(upTo(690))).toMatchObject(refused('685'));
  expect(await fixture.ledgerLines('call')).toEqual(lines);
  await served(upTo(680));
});
