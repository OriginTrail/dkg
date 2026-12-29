// SPDX-License-Identifier: Apache-2.0
/**
 * The router's demotion of a seller that refuses a call for good: behind
 * every other seller for ten minutes, still tried when no other can serve.
 * A seller left out for a while, as long as it is told and never less.
 * One quote for the calls that need it at once, none of which outlives what it
 * said, and none counted for another peer than the one that gave it; how long
 * it stands, from when it came; and
 * whether a route a call waited with still stands by the time its turn comes,
 * and how many calls its seller runs then.
 * And a call with tools among sellers that take them and sellers that do not:
 * which it goes to, in what order, and when it is told none takes them.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { requestDomain, type MarketplaceContracts } from '@origintrail-official/dkg-chain';
import { CALL_RETRY_MS, QUOTES_PER_PICK, Router, UNREACHABLE_MS, hashServiceOffer, serviceIdOf, type ServiceOffer } from '../src/index.js';

const MODEL = 'urn:test:model:router-demotion';
const SERVICE = serviceIdOf(MODEL);

describe('a seller that refuses for good', () => {
  const domain = requestDomain(31337, ethers.Wallet.createRandom().address);
  const wallets = new Map<bigint, ethers.HDNodeWallet>([[1n, ethers.Wallet.createRandom()], [2n, ethers.Wallet.createRandom()]]);
  const offer = (seller: bigint, price: bigint): ServiceOffer => {
    const unsigned = {
      seller, serviceId: SERVICE, serviceClass: 1, unit: 'token' as const, model: MODEL, provenance: 'upstream-claimed' as const, capacity: null,
      peerId: `peer-${seller}`, pricePerUnit: price, priceEpoch: 1, validUntilEpoch: 12, withdrawn: false, signedAt: 1,
    };
    return { ...unsigned, signature: wallets.get(seller)!.signingKey.sign(hashServiceOffer(domain, unsigned)).serialized };
  };

  it('goes behind every other seller for ten minutes, and serves when no other can', async () => {
    let clock = 0;
    let list = [offer(1n, 10n), offer(2n, 20n)];
    const router = new Router({
      chain: {
        isShardingTableMember: async () => true,
        getMarketplaceContracts: async () => ({ requestDomain: domain }) as MarketplaceContracts,
        getIdentityIdForAddress: async (address) => [...wallets].find(([, w]) => w.address === address)?.[0] ?? 0n,
      },
      offers: async () => list,
      quote: async (peer, services) => ({
        seller: peer.slice(5), epoch: 1,
        offers: services.map((s) => ({ serviceId: s, pricePerUnit: peer === 'peer-1' ? '10' : '20', available: true, capacity: null })),
      }),
      clock: () => clock,
    });
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    router.demote(1n);
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });
    // Alone, it still serves.
    list = [offer(1n, 10n)];
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    // Ten minutes on, it is back in its place.
    list = [offer(1n, 10n), offer(2n, 20n)];
    router.demote(1n);
    clock += 10 * 60_000;
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
  });

  it('is left out for as long as it is told, and a shorter time never cuts a longer one short', async () => {
    let clock = 0;
    const router = new Router({
      chain: {
        isShardingTableMember: async () => true,
        getMarketplaceContracts: async () => ({ requestDomain: domain }) as MarketplaceContracts,
        getIdentityIdForAddress: async (address) => [...wallets].find(([, w]) => w.address === address)?.[0] ?? 0n,
      },
      offers: async () => [offer(1n, 10n), offer(2n, 20n)],
      quote: async (peer, services) => ({
        seller: peer.slice(5), epoch: 1,
        offers: services.map((s) => ({ serviceId: s, pricePerUnit: peer === 'peer-1' ? '10' : '20', available: true, capacity: null })),
      }),
      clock: () => clock,
    });
    // A call service's refusal to retry: thirty seconds. Seller 2, out for ten minutes, leaves seller 1 alone to pick.
    router.unreachable(1n, CALL_RETRY_MS);
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });
    router.unreachable(2n);
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    clock += CALL_RETRY_MS;
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    // Out for ten minutes, a later thirty seconds keeps it out for the ten.
    router.unreachable(1n);
    router.unreachable(1n, CALL_RETRY_MS);
    clock += CALL_RETRY_MS;
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    clock += UNREACHABLE_MS;
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
  });
});

describe('a route picked a while ago, or by several calls at once', () => {
  const domain = requestDomain(31337, ethers.Wallet.createRandom().address);
  const wallet = ethers.Wallet.createRandom();
  const unsigned = {
    seller: 1n, serviceId: SERVICE, serviceClass: 1, unit: 'token' as const, model: MODEL, provenance: 'upstream-claimed' as const, capacity: null,
    peerId: 'peer-1', pricePerUnit: 10n, priceEpoch: 1, validUntilEpoch: 12, withdrawn: false, signedAt: 1,
  };
  const offerFrom = (peerId: string): ServiceOffer => {
    const offer = { ...unsigned, peerId };
    return { ...offer, signature: wallet.signingKey.sign(hashServiceOffer(domain, offer)).serialized };
  };
  /** A router with one seller, at the peer its offer names, whose quotes say what `quoted` does as they are asked for, and come once `gate` opens. */
  const setUp = (quoted: Record<string, unknown> = {}) => {
    const state: { clock: number; peerId: string; quoted: Record<string, unknown>; asked: number; gate?: Promise<void>; found?: () => void } =
      { clock: 0, peerId: 'peer-1', quoted, asked: 0 };
    const router = new Router({
      chain: {
        isShardingTableMember: async () => true,
        getMarketplaceContracts: async () => ({ requestDomain: domain }) as MarketplaceContracts,
        getIdentityIdForAddress: async (address) => (address === wallet.address ? 1n : 0n),
      },
      offers: async () => {
        state.found?.();
        return [offerFrom(state.peerId)];
      },
      quote: async (peerId, services) => {
        expect(peerId).toBe(state.peerId);
        state.asked++;
        const { epoch = 1, seller = '1', ...said } = state.quoted;
        await state.gate;
        return { seller, epoch, offers: services.map((s) => ({ serviceId: s, pricePerUnit: '10', available: true, capacity: null, ...said })) };
      },
      clock: () => state.clock,
    });
    /** The next quote comes only once the function returned is called, or fails with what it is given. */
    const hold = () => {
      let settle!: (failure?: Error) => void;
      state.gate = new Promise((resolve, reject) => { settle = (failure) => (failure ? reject(failure) : resolve()); });
      return settle;
    };
    return { state, router, hold, pick: async (needs = {}) => (await router.pick(SERVICE, 1, 100n, needs))! };
  };
  const ROUTE = { seller: 1n, peerId: 'peer-1', pricePerUnit: 10n };
  /** The route once the seller's offer names another peer, for the same service at the same price. */
  const MOVED = { ...ROUTE, peerId: 'peer-2' };
  const askedFor = (state: { asked: number }, times: number) => vi.waitFor(() => expect(state.asked).toBe(times), { timeout: 10_000 });

  it('comes from one quote for all the calls that need it at once, and a later one asks again only when none is kept', async () => {
    const { router, state, hold } = setUp({ parallelCalls: 3 });
    const open = hold();
    const picks = [1, 2, 3].map(() => router.pick(SERVICE, 1, 100n));
    await askedFor(state, 1);
    await new Promise((resolve) => setImmediate(resolve));
    open();
    expect(await Promise.all(picks)).toEqual(Array(3).fill(ROUTE));
    await router.pick(SERVICE, 1, 100n);
    expect(state.asked).toBe(1);
    router.requote(1n);
    await router.pick(SERVICE, 1, 100n);
    expect(state.asked).toBe(2);
  });

  it.each([['the first answer comes first', [0, 1]], ['the second does', [1, 0]]])(
    'comes from a new quote once the one asked for before no longer holds, and keeps the new one alone, when %s', async (_what, order) => {
      const { router, state, hold, pick } = setUp({ parallelCalls: 1 });
      const opens = [hold()];
      const before = pick();
      await askedFor(state, 1);
      // The seller says something else from here on, and a call was told so.
      router.requote(1n);
      state.quoted = { parallelCalls: 5 };
      opens.push(hold());
      const after = [pick(), pick()];
      await askedFor(state, 2);
      const answers = [before, Promise.all(after)];
      for (const i of order as number[]) {
        opens[i]!();
        await answers[i];
        // The first answer goes to the call that waited for it, whichever comes last, and is kept for no other.
        const kept = i === 1 || order[0] === 1 ? 5 : null;
        expect([router.placesAt(ROUTE, SERVICE, 1), router.lastQuote(1n, SERVICE)?.available]).toEqual([kept, kept ? true : undefined]);
      }
      expect(await Promise.all(answers)).toEqual([ROUTE, [ROUTE, ROUTE]]);
      await pick();
      expect(state.asked).toBe(2);
    });

  it('is still picked from its seller when only a request from before its quote was dropped failed', async () => {
    const { router, state, hold, pick } = setUp({ parallelCalls: 2 });
    const fail = hold();
    const before = router.pickFor(SERVICE, 1, 100n);
    await askedFor(state, 1);
    router.requote(1n);
    hold()();
    expect(await pick()).toEqual(ROUTE);
    fail(new Error('no answer'));
    expect(await before).toEqual({ route: null, reason: 'no_seller' });
    expect([await pick(), router.placesAt(ROUTE, SERVICE, 1), state.asked]).toEqual([ROUTE, 2, 2]);
    // One that is the present one does leave its seller out.
    router.requote(1n);
    hold()(new Error('no answer'));
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    expect(state.asked).toBe(3);
  });

  it('comes from no quote that names another seller, which leaves its own neither out nor without the last one it gave', async () => {
    const { router, state, hold, pick } = setUp({ parallelCalls: 3 });
    await pick();
    const last = () => router.lastQuote(1n, SERVICE);
    // Out by now, and still the last one while the next is asked for, and after an answer that is not this seller's.
    state.clock = 5 * 60_000;
    state.quoted = { seller: '2', parallelCalls: 5 };
    const open = hold();
    const picking = router.pick(SERVICE, 1, 100n);
    await askedFor(state, 2);
    expect(last()).toEqual({ available: true, at: 0 });
    open();
    expect([await picking, last()]).toEqual([null, { available: true, at: 0 }]);
    state.quoted = { parallelCalls: 4 };
    expect([await pick(), last(), router.placesAt(ROUTE, SERVICE, 1), state.asked]).toEqual([ROUTE, { available: true, at: 300 }, 4, 3]);
  });

  it('comes from a quote of its own peer: one that a newer offer names is asked for its own, and says itself what it runs at once and takes', async () => {
    const { router, state, pick } = setUp({ parallelCalls: 4 });
    expect([await pick(), router.placesAt(ROUTE, SERVICE, 1)]).toEqual([ROUTE, 4]);
    // The seller moves to a node of an earlier release, which takes tools.
    Object.assign(state, { peerId: 'peer-2', quoted: { tools: true } });
    expect(router.placesAt(MOVED, SERVICE, 1)).toBeNull();
    expect(await pick({ tools: true })).toEqual(MOVED);
    expect([router.placesAt(MOVED, SERVICE, 1), router.placesAt(ROUTE, SERVICE, 1), state.asked]).toEqual(['alone', null, 2]);
  });

  it.each([['fails', null], ['answers', ROUTE]])(
    'comes from a new request to the peer a newer offer names while the old one has not answered, whether that one then %s', async (_what, first) => {
      const { router, state, hold, pick } = setUp({ parallelCalls: 4 });
      const answers = hold();
      const before = router.pick(SERVICE, 1, 100n);
      await askedFor(state, 1);
      Object.assign(state, { peerId: 'peer-2', quoted: { parallelCalls: 2 } });
      hold()();
      expect(await pick()).toEqual(MOVED);
      answers(first ? undefined : new Error('no answer'));
      expect(await before).toEqual(first);
      // The old peer's answer is not kept for the new one, and its failure does not leave the seller out.
      expect([await pick(), router.placesAt(MOVED, SERVICE, 1), router.placesAt(ROUTE, SERVICE, 1), state.asked]).toEqual([MOVED, 2, null, 2]);
    });

  it('comes from a quote asked for its own epoch, and keeps that of the last epoch asked for, though the one before comes last', async () => {
    const { router, state, hold, pick } = setUp({ epoch: 1, parallelCalls: 1 });
    const openEarly = hold();
    const early = pick();
    await askedFor(state, 1);
    // The offer is priced from epoch 1 to 12, so epoch 2's calls ask it too: a request of their own.
    state.quoted = { epoch: 2, parallelCalls: 2 };
    hold()();
    const next = () => router.pick(SERVICE, 2, 100n);
    expect(await next()).toEqual(ROUTE);
    openEarly();
    // Its answer is for the call that asked for it, and takes no other's place.
    expect(await early).toEqual(ROUTE);
    expect([router.placesAt(ROUTE, SERVICE, 2), router.placesAt(ROUTE, SERVICE, 1)]).toEqual([2, null]);
    expect([await next(), state.asked]).toEqual([ROUTE, 2]);
    // The seller is in epoch 2 by now: nothing for a call of the epoch before.
    expect([await pick(), state.asked]).toEqual([null, 3]);
  });

  it('stands while the quote it came from is kept, for its service and epoch alone, and says how many calls run at once', async () => {
    const { state, router, pick } = setUp({ parallelCalls: 3 });
    const route = await pick();
    expect(route).toEqual(ROUTE);
    expect(router.placesAt(route, SERVICE, 1)).toBe(3);
    expect(router.placesAt(route, SERVICE, 2)).toBeNull();
    expect(router.placesAt(route, serviceIdOf('urn:test:model:another'), 1)).toBeNull();
    state.clock += 5 * 60_000;
    expect(router.placesAt(route, SERVICE, 1)).toBeNull();
  });

  it('stands for five minutes from when its quote came, however long that took', async () => {
    const { state, router, hold } = setUp({ parallelCalls: 3 });
    const open = hold();
    const picking = router.pick(SERVICE, 1, 100n);
    await askedFor(state, 1);
    state.clock = 310_000;
    open();
    const route = (await picking)!;
    expect(router.lastQuote(1n, SERVICE)).toEqual({ available: true, at: 310 });
    state.clock += 5 * 60_000 - 1;
    expect(router.placesAt(route, SERVICE, 1)).toBe(3);
    state.clock += 1;
    expect(router.placesAt(route, SERVICE, 1)).toBeNull();
  });

  it('comes from a new quote where the one kept goes out while the sellers are looked for', async () => {
    const { state, router, pick } = setUp({ parallelCalls: 3 });
    await pick();
    state.found = () => { state.clock += 5 * 60_000; };
    expect(router.placesAt(await pick(), SERVICE, 1)).toBe(3);
    expect(state.asked).toBe(2);
  });

  it.each([
    ['did not answer', (r: Router) => r.unreachable(1n)],
    ['refused for good', (r: Router) => r.demote(1n)],
    ['sent a receipt that failed a check', (r: Router) => r.failed(1n, 1)],
    ['refused the price', (r: Router) => r.requote(1n)],
  ])('no longer stands once its seller %s', async (_what, happens) => {
    const { router, pick } = setUp();
    const route = await pick();
    expect(router.placesAt(route, SERVICE, 1)).toBe('alone');
    happens(router);
    expect(router.placesAt(route, SERVICE, 1)).toBeNull();
  });

  it('does not stand by a quote that came in after its seller was left out', async () => {
    const { state, router, hold, pick } = setUp();
    const open = hold();
    const picking = pick();
    await askedFor(state, 1);
    router.failed(1n, 1);
    open();
    expect(router.placesAt(await picking, SERVICE, 1)).toBeNull();
  });

  it('stands under a newer quote when that says the same price, and takes tools for a call with them, with as many calls at once as it says', async () => {
    const same = { parallelCalls: 3, tools: true };
    const { state, router, pick } = setUp(same);
    const route = await pick({ tools: true });
    const placesAt = async (quoted: Record<string, unknown>, needs = {}) => {
      state.quoted = quoted;
      router.requote(1n);
      await pick();
      return router.placesAt(route, SERVICE, 1, needs);
    };
    expect(await placesAt(same, { tools: true })).toBe(3);
    expect(await placesAt({ ...same, pricePerUnit: '9' })).toBeNull();
    expect(await placesAt({ ...same, pricePerUnit: '11' })).toBeNull();
    expect(await placesAt({ ...same, parallelCalls: 1 })).toBe(1);
    expect(await placesAt({ tools: true })).toBe('alone');
    expect(await placesAt({ parallelCalls: 3 })).toBe(3);
    expect(await placesAt({ parallelCalls: 3 }, { tools: true })).toBeNull();
  });
});

describe('a call with tools among sellers that take them and sellers that do not', () => {
  const domain = requestDomain(31337, ethers.Wallet.createRandom().address);
  const wallets = new Map<bigint, ethers.HDNodeWallet>();
  /** Seller `n` at price `n`: the lower the number, the earlier the router asks it. */
  const offer = (seller: bigint): ServiceOffer => {
    if (!wallets.has(seller)) wallets.set(seller, ethers.Wallet.createRandom());
    const unsigned = {
      seller, serviceId: SERVICE, serviceClass: 1, unit: 'token' as const, model: MODEL, provenance: 'upstream-claimed' as const, capacity: null,
      peerId: `peer-${seller}`, pricePerUnit: seller, priceEpoch: 1, validUntilEpoch: 12, withdrawn: false, signedAt: 1,
    };
    return { ...unsigned, signature: wallets.get(seller)!.signingKey.sign(hashServiceOffer(domain, unsigned)).serialized };
  };

  /**
   * A router over sellers 1..`count`; those in `tools` take tool calls, those in `down` do not answer, and those in
   * `unavailable` answer that they cannot serve now; `asked` counts quotes.
   */
  function routerOf(count: number, tools: Set<bigint>, down = new Set<bigint>(), clock?: () => number, unavailable = new Set<bigint>()) {
    const offers = Array.from({ length: count }, (_, i) => offer(BigInt(i + 1)));
    const asked: bigint[] = [];
    const router = new Router({
      chain: {
        isShardingTableMember: async () => true,
        getMarketplaceContracts: async () => ({ requestDomain: domain }) as MarketplaceContracts,
        getIdentityIdForAddress: async (address) => [...wallets].find(([, w]) => w.address === address)?.[0] ?? 0n,
      },
      offers: async () => offers,
      quote: async (peer, services) => {
        const seller = BigInt(peer.slice(5));
        asked.push(seller);
        if (down.has(seller)) throw new Error('unreachable');
        return {
          seller: seller.toString(), epoch: 1,
          offers: services.map((s) => ({
            serviceId: s, pricePerUnit: seller.toString(), available: !unavailable.has(seller), capacity: null, ...(tools.has(seller) ? { tools: true } : {}),
          })),
        };
      },
      ...(clock ? { clock } : {}),
    });
    return { router, asked };
  }

  it('reads past cheaper sellers that take no tools, even with no quote kept, and a text call still goes to the cheapest', async () => {
    const { router, asked } = routerOf(4, new Set([4n]));
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toMatchObject({ route: { seller: 4n } });
    expect(asked).toEqual([1n, 2n, 3n, 4n]);
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 4n });
    // The seller it stays with takes tools; a text call with no seller kept goes to the cheapest.
    const text = routerOf(4, new Set([4n]));
    expect(await text.router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
  });

  it('skips the seller it stays with when that one takes no tools, and goes back to it for text', async () => {
    const { router } = routerOf(3, new Set([3n]));
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toMatchObject({ route: { seller: 3n } });
  });

  it('puts a seller whose kept quote takes tools ahead of cheaper ones that do not, once their quotes are kept', async () => {
    // More cheaper sellers without tools than one pick reads: the first pick stops short of the one that takes them.
    const count = QUOTES_PER_PICK + 2;
    const { router, asked } = routerOf(count, new Set([BigInt(count)]));
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toEqual({ route: null, reason: 'no_seller' });
    expect(asked).toHaveLength(QUOTES_PER_PICK);
    // Their quotes kept say they take none, so they go behind the rest: the next pick reaches the one that does.
    asked.length = 0;
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toMatchObject({ route: { seller: BigInt(count) } });
    expect(asked).toEqual([BigInt(QUOTES_PER_PICK + 1), BigInt(count)]);
  });

  it('reaches a demoted seller that takes tools past twelve that do not, once their quotes are kept: kept ones are not searched', async () => {
    // The one that takes tools is the cheapest, but a refusal for good put it behind every other.
    const { router, asked } = routerOf(QUOTES_PER_PICK + 1, new Set([1n]));
    router.demote(1n);
    // The first pick asks the twelve ahead of it and stops at the bound: no route for now, not "none takes tools".
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toEqual({ route: null, reason: 'no_seller' });
    expect(asked).toHaveLength(QUOTES_PER_PICK);
    expect(asked).not.toContain(1n);
    // Their kept quotes say they take none, so the next pick does not search them, and asks the one that does.
    asked.length = 0;
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toMatchObject({ route: { seller: 1n } });
    expect(asked).toEqual([1n]);
    // A text call still goes past the demoted seller, to the cheapest of the others.
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });
  });

  it('says none takes tools only once every seller said so, and not while one that may is unreachable', async () => {
    expect(await routerOf(3, new Set()).router.pickFor(SERVICE, 1, 100n, { tools: true })).toEqual({ route: null, reason: 'tools_unsupported' });
    expect(await routerOf(3, new Set([2n]), new Set([2n])).router.pickFor(SERVICE, 1, 100n, { tools: true })).toEqual({ route: null, reason: 'no_seller' });
    // A text call is served by any of them.
    expect(await routerOf(3, new Set()).router.pickFor(SERVICE, 1, 100n)).toMatchObject({ route: { seller: 1n } });
  });

  it('is no route for now, not "none takes tools", while the seller that takes them cannot serve: from new quotes, from kept ones, and with none available', async () => {
    // Seller 1 serves, without tools; seller 2 takes tools, but answers that it cannot serve now.
    const { router, asked } = routerOf(2, new Set([2n]), new Set(), undefined, new Set([2n]));
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toEqual({ route: null, reason: 'no_seller' });
    expect(asked).toEqual([1n, 2n]);
    // At once again, from the quotes kept: the same, and nothing asked.
    asked.length = 0;
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toEqual({ route: null, reason: 'no_seller' });
    expect(asked).toEqual([]);
    // A text call goes to the one that serves.
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    // No seller can serve now: no route for now, with tools or without.
    const none = routerOf(2, new Set([2n]), new Set(), undefined, new Set([1n, 2n])).router;
    expect(await none.pickFor(SERVICE, 1, 100n, { tools: true })).toEqual({ route: null, reason: 'no_seller' });
    expect(await none.pickFor(SERVICE, 1, 100n)).toEqual({ route: null, reason: 'no_seller' });
  });

  it('stays no route for now while a seller that may take tools is held out after its quote failed, and goes to it once it is back', async () => {
    let clock = 0;
    const down = new Set([2n]);
    const { router, asked } = routerOf(2, new Set([2n]), down, () => clock);
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toEqual({ route: null, reason: 'no_seller' });
    // At once again: seller 2 is held out for ten minutes, not asked, and may still take tools.
    asked.length = 0;
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toEqual({ route: null, reason: 'no_seller' });
    expect(asked).not.toContain(2n);
    // Ten minutes on, it answers, and serves the call.
    down.clear();
    clock += 10 * 60_000;
    expect(await router.pickFor(SERVICE, 1, 100n, { tools: true })).toMatchObject({ route: { seller: 2n } });
  });
});
