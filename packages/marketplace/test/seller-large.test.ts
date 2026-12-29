// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's places for large calls on their own: how many, for whom, for
 * how long, and what a stream may send; and the terms, the room and the turns
 * that the two ends count by.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { requestDomain } from '@origintrail-official/dkg-chain';
import {
  ANSWER_MS, LARGE_CALLS, LargeCalls, LargeRoom, MAX_CONTEXT_TOKENS, PEER_LIMITS, PLACE_MS, READ_MS, STRANGER_BYTES, UNUSED_WAIT_MS, UpstreamError,
  inputUnitsUnder, largeCallsAtOnce, largeTermsOf, resolveSellerConfig, signAsk, type AskReads, type AskTerms, type LargeAsk, type LargeCallAsked, type MarketplaceConfig,
} from '../src/index.js';
import { SellerTurns } from '../src/gateway-large.js';

const SERVICE = `0x${'0a'.repeat(32)}`;
const TERMS = largeTermsOf(200_000);
const asked = (peerId = 'p1', subscriptionId = '0x01', more: Partial<LargeCallAsked> = {}): LargeCallAsked => ({
  peerId, subscriptionId, serviceId: SERVICE, signer: 's', bytes: 900_000, messages: 3, maxUnits: '100', ...more,
});
/** The request digests of two calls. */
const [D1, D2] = [`0x${'d1'.repeat(32)}`, `0x${'d2'.repeat(32)}`];
const CALL = { digest: D1, subscriptionId: '0x01', serviceId: SERVICE, messages: 3 };

let room: LargeRoom;
let large: LargeCalls;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  room = new LargeRoom(2);
  large = new LargeCalls([{ serviceId: SERVICE, contextTokens: 200_000 }], undefined, room);
});
afterEach(() => { vi.useRealTimers(); });

describe('a place', () => {
  it('is one per peer and per subscription, and no more than the node has room for', () => {
    expect(large.give(asked(), TERMS)).toBe(true);
    expect(large.give(asked('p1', '0x02'), TERMS)).toBe(false);
    expect(large.give(asked('p2', '0x01'), TERMS)).toBe(false);
    expect(large.give(asked('p2', '0x02'), TERMS)).toBe(true);
    expect(large.give(asked('p3', '0x03'), TERMS)).toBe(false);
    expect(room.free).toBe(0);
  });

  it('that no call comes to is free after 30 s, however often it is asked for, and its subscription waits 5 minutes', () => {
    large.give(asked(), TERMS);
    vi.advanceTimersByTime(PLACE_MS - 1_000);
    expect(large.giveAgain(asked('p1', '0x01', { call: D1 }))).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(room.free).toBe(2);
    expect(large.give(asked(), TERMS)).toBe(false);
    vi.advanceTimersByTime(UNUSED_WAIT_MS);
    expect(large.give(asked(), TERMS)).toBe(true);
  });

  it('lets a stream send what the question named, and a new stream of the same peer ends the one still read', () => {
    large.give(asked(), TERMS);
    const ended = vi.fn();
    const first = large.grants('p1', ended);
    expect(first.maxBytes).toBe(900_000 + PEER_LIMITS.envelopeBytes);
    const second = large.grants('p1', vi.fn());
    expect(ended).toHaveBeenCalledOnce();
    first.release!();
    second.release!();
    expect(room.free).toBe(1);
  });

  it('ends a stream that sends too slowly', () => {
    large.give(asked(), TERMS);
    const ended = vi.fn();
    large.grants('p1', ended);
    vi.advanceTimersByTime(READ_MS);
    expect(ended).toHaveBeenCalledOnce();
  });

  it('is not held past the time of a call by streams that never bring it', () => {
    large.give(asked(), TERMS);
    for (let ms = 0; ms <= LARGE_CALLS.answeredByMs; ms += 20_000) {
      large.grants('p1', vi.fn()).release?.();
      vi.advanceTimersByTime(20_000);
      large.giveAgain(asked('p1', '0x01', { call: D1 }));
    }
    expect(large.grants('p1', vi.fn()).maxBytes).toBe(STRANGER_BYTES);
    vi.advanceTimersByTime(75_000);
    expect(room.free).toBe(2);
  });

  it('waits for a call that broke off for as long as its buyer asks again, and is free after that', () => {
    large.give(asked(), TERMS);
    large.grants('p1', vi.fn()).release!();
    // The buyer's last question, and its answer on the way.
    vi.advanceTimersByTime(LARGE_CALLS.askAgainForMs + PEER_LIMITS.quoteTimeoutMs);
    expect(large.giveAgain(asked('p1', '0x01', { call: D1 }))).toBe(true);
    vi.advanceTimersByTime(LARGE_CALLS.brokenOffMs - 1);
    expect(room.free).toBe(1);
    vi.advanceTimersByTime(1);
    expect(room.free).toBe(2);
    expect(large.give(asked(), TERMS)).toBe(false);
  });

  it('serves its call once, and is held while it runs', () => {
    large.give(asked(), TERMS);
    const stream = large.grants('p1', vi.fn());
    expect(large.take('p1', { ...CALL, serviceId: '0x02' })).toBeUndefined();
    expect(large.take('p1', { ...CALL, messages: 4 })).toBeUndefined();
    const place = large.take('p1', CALL)!;
    expect(place).toMatchObject({ terms: TERMS, call: D1 });
    place.used = true;
    expect(large.take('p1', CALL)).toBeUndefined();
    expect(room.free).toBe(1);
    stream.release!();
    expect(room.free).toBe(2);
    expect(large.give(asked(), TERMS)).toBe(true);
  });

  it('is given again to the call it belongs to alone: the one named for it, or the one that took it', () => {
    const again = (call?: string, more: Partial<LargeCallAsked> = {}) => large.giveAgain(asked('p1', '0x01', { ...(call ? { call } : {}), ...more }));
    large.give(asked(), TERMS);
    expect(again()).toBe(false);
    expect(again(D1, { bytes: 1 })).toBe(false);
    expect(again(D1)).toBe(true);
    expect(again(D2)).toBe(false);
    const stream = large.grants('p1', vi.fn());
    expect(large.take('p1', { ...CALL, digest: D2 })).toBeUndefined();
    expect(large.take('p1', CALL)).toBeDefined();
    expect([again(), again(D1), again(D2)]).toEqual([false, true, false]);
    stream.release!();
  });

  it('outlives the first stream of a call asked for again while it ran, for its next one', () => {
    large.give(asked(), TERMS);
    const first = large.grants('p1', vi.fn());
    large.take('p1', CALL)!.used = true;
    expect(large.giveAgain(asked('p1', '0x01', { call: D1 }))).toBe(true);
    first.release!();
    const second = large.grants('p1', vi.fn());
    expect(second.maxBytes).toBeGreaterThan(STRANGER_BYTES);
    large.answered('p1', D1);
    second.release!();
    expect(room.free).toBe(2);
    expect(large.mayGive('p1', '0x01')).toBe(true);
  });

  it('whose call was not its subscription’s own is followed by the same wait as one no call came to', () => {
    large.give(asked(), TERMS);
    const stream = large.grants('p1', vi.fn());
    large.take('p1', CALL);
    stream.release!();
    expect(room.free).toBe(2);
    expect(large.give(asked(), TERMS)).toBe(false);
    vi.advanceTimersByTime(UNUSED_WAIT_MS);
    expect(large.give(asked(), TERMS)).toBe(true);
  });

  it('is no reason to stop large calls when a call is counted past its cap but not past the context', () => {
    large.give(asked(), TERMS);
    large.grants('p1', vi.fn());
    const place = large.take('p1', CALL)!;
    large.tooLong(place, 'm', TERMS.maxInputUnits);
    expect(large.termsOf(SERVICE)).toEqual(TERMS);
    large.tooLong(place, 'm', TERMS.maxInputUnits + 1);
    expect(large.termsOf(SERVICE)).toBeUndefined();
  });

  it("gives the backend what is left of the call's time, and nothing with too little left", () => {
    large.give(asked(), TERMS);
    large.grants('p1', vi.fn());
    const place = large.take('p1', CALL)!;
    expect(large.backendMsFor(place, 270_000)).toBe(LARGE_CALLS.backendMs);
    expect(large.backendMsFor(place, 100_000)).toBe(80_000);
    expect(large.backendMsFor(place, 79_000)).toBe(0);
    vi.advanceTimersByTime(180_000);
    expect(large.backendMsFor(place, 270_000)).toBe(70_000);
    vi.advanceTimersByTime(20_000);
    expect(large.backendMsFor(place, 270_000)).toBe(0);
  });
});

describe('a question before a large call', () => {
  const session = new ethers.Wallet(`0x${'33'.repeat(32)}`);
  const domain = requestDomain(31337, `0x${'44'.repeat(20)}`);
  const NOW = 1_000_000;
  const question = (over: Partial<AskTerms> = {}, key = session): LargeAsk => {
    const terms: AskTerms = {
      subscriptionId: `0x${'01'.repeat(32)}`, bytes: 900_000, messages: 3, maxUnits: '600000', askedAt: NOW, serviceId: SERVICE, seller: 7n, peerId: 'p1', ...over,
    };
    const { serviceId: _service, seller: _seller, peerId: _peer, ...ask } = terms;
    return { ...ask, signature: signAsk(key, domain, terms) };
  };
  const reads = (over: Partial<AskReads> = {}, subscription: object = {}): AskReads => ({
    from: 'p1', domain, seller: 7n, times: { epoch: 4, now: NOW } as never,
    chain: { grantEnd: async () => NOW + 1, budgetLeft: async () => 10_000_000n },
    mayRead: () => true, isCurrent: () => true, unlanded: () => 0n, isKept: () => false,
    entryOf: () => ({ read: Promise.resolve({ epoch: 4, sessionKey: session.address, accountId: 1n, buyer: 'b', grantNonce: 0n, ...subscription }) }) as never,
    budgetsOf: async () => [{ serviceId: SERVICE, maxPricePerUnit: 100n }] as never,
    ...over,
  });
  const ask = (q: LargeAsk, r: AskReads = reads()) => large.answer(q, SERVICE, 10n, r);

  it('gets a place from the subscription’s own session key, at its own peer', async () => {
    expect(await ask(question())).toBe('ready');
    expect(room.free).toBe(1);
  });

  it.each<[string, LargeAsk, AskReads]>([
    ['another key', question({}, new ethers.Wallet(`0x${'55'.repeat(32)}`)), reads()],
    ['another peer', question(), reads({ from: 'p2' })],
    ['another seller', question({ seller: 8n }), reads()],
    ['another service', question({ serviceId: `0x${'0b'.repeat(32)}` }), reads()],
    ['another size than it signed', { ...question(), bytes: 800_000 }, reads()],
    ['a call it did not sign for', { ...question(), call: D1 }, reads({ isKept: () => true })],
    ['a signature nobody made', { ...question(), signature: `0x${'00'.repeat(65)}` }, reads()],
    ['an old question', question({ askedAt: NOW - 121 }), reads()],
    ['another epoch’s subscription', question(), reads({}, { epoch: 3 })],
    ['no subscription', question(), reads({ entryOf: () => undefined })],
    ['a grant that ended', question(), reads({ chain: { grantEnd: async () => NOW, budgetLeft: async () => 10_000_000n } })],
    ['no more reads for the peer', question(), reads({ mayRead: () => false })],
    ['a subscription that changed meanwhile', question(), reads({ isCurrent: () => false })],
    ['a chain that does not answer', question(), reads({ chain: { grantEnd: async () => NOW + 1, budgetLeft: async () => { throw new Error('down'); } } })],
    ['a seller before its first look at the chain', question(), reads({ times: undefined })],
  ])('gets none for %s', async (_name, q, r) => {
    expect(await ask(q, r)).toBe('busy');
    expect(room.free).toBe(2);
  });

  it('gets none that its buyer would no longer wait for', async () => {
    const slow = reads({ chain: { grantEnd: async () => NOW + 1, budgetLeft: async () => { vi.advanceTimersByTime(ANSWER_MS); return 10_000_000n; } } });
    expect(await ask(question(), slow)).toBe('busy');
    expect(await ask(question())).toBe('ready');
  });

  it('is told of a call too large, and of a budget that does not cover all of it', async () => {
    expect(await ask(question({ bytes: 1_000_000 }))).toBe('too_large');
    expect(await ask(question({ messages: 4_097 }))).toBe('too_large');
    const left = (value: bigint, unlanded = 0n) => reads({ chain: { grantEnd: async () => NOW + 1, budgetLeft: async () => value }, unlanded: () => unlanded });
    expect(await ask(question(), left(5_999_999n))).toBe('no_budget');
    expect(await ask(question(), left(6_000_000n, 1n))).toBe('no_budget');
    expect(await ask(question(), reads({ budgetsOf: async () => [] }))).toBe('no_budget');
    expect(await ask(question(), left(6_000_000n))).toBe('ready');
  });

  /** A budget with nothing left, at a seller that keeps the answer of the call `D1`. */
  const spent = () => reads({
    chain: { grantEnd: async () => NOW + 1, budgetLeft: async () => 0n },
    isKept: (digest, subscriptionId) => digest === D1 && subscriptionId === question().subscriptionId,
  });

  it('that names no call is for a new one: busy beside a call with the same numbers, and its budget is checked', async () => {
    expect(await ask(question())).toBe('ready');
    expect(await ask(question())).toBe('busy');
    const stream = large.grants('p1', vi.fn());
    large.take('p1', { ...CALL, subscriptionId: question().subscriptionId })!.used = true;
    expect(await ask(question())).toBe('busy');
    stream.release!();
    expect(await ask(question(), spent())).toBe('no_budget');
  });

  it('for a call the seller keeps the answer of needs no budget, and any other digest does', async () => {
    expect(await ask(question({ call: D2 }), spent())).toBe('no_budget');
    expect(await ask(question({ call: D1 }), spent())).toBe('ready');
    // The place is that call's: no other is taken in it, and its answer uses it.
    const stream = large.grants('p1', vi.fn());
    expect(large.take('p1', { ...CALL, digest: D2, subscriptionId: question().subscriptionId })).toBeUndefined();
    large.answered('p1', D1);
    stream.release!();
    expect(await ask(question({ call: D1 }), spent())).toBe('ready');
    // One it was given and did not use has its subscription wait, too.
    vi.advanceTimersByTime(PLACE_MS);
    expect(room.free).toBe(2);
    expect(await ask(question({ call: D1 }), spent())).toBe('busy');
    vi.advanceTimersByTime(UNUSED_WAIT_MS);
    expect(await ask(question({ call: D1 }), spent())).toBe('ready');
  });

  it('that names a call has its budget checked for a call the seller never had, and the place is that call’s', async () => {
    expect(await ask(question({ call: D2 }))).toBe('ready');
    large.grants('p1', vi.fn());
    const at = { ...CALL, subscriptionId: question().subscriptionId };
    expect(large.take('p1', at)).toBeUndefined();
    expect(large.take('p1', { ...at, digest: D2 })).toBeDefined();
  });
});

describe('a backend too busy for a large call', () => {
  const placed = () => {
    large.give(asked(), TERMS);
    large.grants('p1', vi.fn());
    return large.take('p1', CALL)!;
  };

  it.each([429, 503, 529])('that answers %i is asked again after 10, 20 and 40 s', async (status) => {
    const times: number[] = [];
    const start = Date.now();
    const answer = large.complete(placed(), 270_000, async () => {
      times.push(Date.now() - start);
      if (times.length < 4) throw new UpstreamError('busy', status);
      return 'served';
    });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(await answer).toBe('served');
    expect(times).toEqual([0, 10_000, 30_000, 70_000]);
  });

  it('is given up after the last try, and at once for any other error', async () => {
    const place = placed();
    const run = vi.fn(async () => { throw new UpstreamError('busy', 429); });
    const busy = expect(large.complete(place, 270_000, run)).rejects.toThrow('busy');
    await vi.advanceTimersByTimeAsync(70_000);
    await busy;
    expect(run).toHaveBeenCalledTimes(4);
    for (const err of [new UpstreamError('broken', 500), new UpstreamError('no answer'), new Error('other')]) {
      const once = vi.fn(async () => { throw err; });
      await expect(large.complete(place, 270_000, once)).rejects.toBe(err);
      expect(once).toHaveBeenCalledOnce();
    }
  });

  it('gets for each try what is left of the 250 s, none with less than 60 s, and never ends after them', async () => {
    /** Each try takes `takes` seconds, or all of its limit when that is less; `busy` of them say the backend is busy. */
    const runOf = async (takes: number[], busy: number) => {
      const start = Date.now();
      const tries: Array<{ at: number; limit: number }> = [];
      const done = large.complete(placed(), 270_000, async (limit) => {
        const n = tries.push({ at: (Date.now() - start) / 1_000, limit: limit / 1_000 });
        if (takes[n - 1]) await new Promise((resolve) => setTimeout(resolve, Math.min(takes[n - 1]! * 1_000, limit)));
        if (n <= busy) throw new UpstreamError('busy', 429);
        return 'served';
      }).then((r) => r, () => 'refused').then((result) => ({ result, end: (Date.now() - start) / 1_000, tries }));
      await vi.advanceTimersByTimeAsync(300_000);
      return done;
    };
    // Busy at once, three times: 70 s of waiting, and the last try has the 180 s left.
    expect(await runOf([0, 0, 0, 500], 3)).toEqual({
      result: 'served', end: 250, tries: [{ at: 0, limit: 210 }, { at: 10, limit: 210 }, { at: 30, limit: 210 }, { at: 70, limit: 180 }],
    });
    // A backend slow to say so: the fourth try would start at 220 s with 30 s left, so there is none.
    large = new LargeCalls([{ serviceId: SERVICE, contextTokens: 200_000 }], undefined, new LargeRoom(2));
    expect(await runOf([50, 50, 50, 50], 4)).toEqual({
      result: 'refused', end: 180, tries: [{ at: 0, limit: 210 }, { at: 60, limit: 190 }, { at: 130, limit: 120 }],
    });
  });

  it('is not asked again with less than a minute left for it', async () => {
    const run = vi.fn(async () => { throw new UpstreamError('busy', 429); });
    await expect(large.complete(placed(), 85_000, run)).rejects.toThrow('busy');
    expect(run).toHaveBeenCalledOnce();
  });
});

describe('the terms and the setting', () => {
  it('follow the context, between 512 KiB and 5 MiB', () => {
    expect(largeTermsOf(1_000)).toEqual({ contextTokens: 1_000, maxBytes: 524_288, maxInputUnits: 1_050 });
    expect(largeTermsOf(400_000)).toEqual({ contextTokens: 400_000, maxBytes: 2_000_000, maxInputUnits: 420_000 });
    expect(largeTermsOf(MAX_CONTEXT_TOKENS).maxBytes).toBe(5 * 1024 * 1024);
  });

  it('count an input at the smaller of its bytes and the context, and as before without terms', () => {
    const body = (bytes: number) => ({ messages: [{ role: 'user' as const, content: 'a'.repeat(bytes) }], max_tokens: 1 });
    expect(inputUnitsUnder(body(3_000_000), undefined)).toBe(3_000_024n);
    expect(inputUnitsUnder(body(3_000_000), largeTermsOf(1_000_000))).toBe(1_050_000n);
    expect(inputUnitsUnder(body(600_000), largeTermsOf(1_000_000))).toBe(600_024n);
    expect(inputUnitsUnder(body(900_000), largeTermsOf(200_000))).toBe(524_288n);
  });

  it('come from `contextTokens`, a whole number up to 1,048,576, and nothing is taken without it', () => {
    const config = (contextTokens?: unknown): MarketplaceConfig => ({
      seller: {
        enabled: true,
        services: [{
          model: 'urn:test:model:a', pricePerUnit: '1', ...(contextTokens === undefined ? {} : { contextTokens: contextTokens as number }),
          backend: { kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'a' },
        }],
      },
    });
    expect(resolveSellerConfig(config(1_048_576))!.services[0]).toMatchObject({ contextTokens: 1_048_576 });
    expect(resolveSellerConfig(config())!.services[0]).not.toHaveProperty('contextTokens');
    for (const bad of [0, -1, 1.5, '200000', null]) expect(() => resolveSellerConfig(config(bad))).toThrow('contextTokens');
    expect(() => resolveSellerConfig(config(1_048_577))).toThrow("a model with a longer context can't take large calls yet");
    expect(new LargeCalls([{ serviceId: SERVICE }]).enabled).toBe(false);
  });

  it('give a node room for 2 to 16 large calls, by its heap', () => {
    const GIB = 1024 ** 3;
    expect([GIB / 4, GIB, 2 * GIB, 64 * GIB].map(largeCallsAtOnce)).toEqual([2, 4, 8, 16]);
  });
});

describe("the turns of a subscription's calls at a seller", () => {
  it('let small calls run together, a large one alone, in the order they came', async () => {
    const turns = new SellerTurns();
    const order: string[] = [];
    const enter = (name: string, isLarge: boolean) => turns.enter('s:1', isLarge).then((leave) => { order.push(name); return leave; });
    const a = await enter('a', false);
    const b = await enter('b', false);
    const c = enter('C', true);
    const d = enter('d', false);
    const elsewhere = await turns.enter('s:2', true);
    expect(turns.withLarge('s')).toEqual(new Set([1n, 2n]));
    elsewhere();
    a();
    await Promise.resolve();
    expect(order).toEqual(['a', 'b']);
    b();
    const leaveC = await c;
    expect(order).toEqual(['a', 'b', 'C']);
    leaveC();
    (await d)();
    expect(order).toEqual(['a', 'b', 'C', 'd']);
    expect(turns.isFree('s:1', true)).toBe(true);
    expect(turns.withLarge('s').size).toBe(0);
  });
});
