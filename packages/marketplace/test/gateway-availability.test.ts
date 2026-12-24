import { ChainRpcTransportError, SettlementChanged, SettlementUnreadable, subscriptionIdOf } from '@origintrail-official/dkg-chain';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogView, serviceDetailView, serviceIdOf } from '../src/index.js';

import { blocksOf } from './block.js';
import { MODEL, NODE, SERVICE, CHAT, body, createGatewayFixture } from './gateway-fixture.js';
let fixture: Awaited<ReturnType<typeof createGatewayFixture>>;
/** What an endpoint's refusal of a kind of reference has a view fail with. */
const unsupported = new SettlementUnreadable('no endpoint takes this reference', false);
beforeEach(async () => { fixture = await createGatewayFixture(); return fixture.close; });

describe('settlement availability', () => {
  it('does not pair the pre-landing balance with holds released during a tick', async () => {
    await fixture.setUp(700n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    const { chain, gateway } = fixture;
    const id = subscriptionIdOf(NODE.address, (await chain.getEpochTimes()).epoch);
    expect(gateway.heldValue(id, 0)).toBe(120n);
    // Every balance read is of a block before the landing, which is confirmed each time: the endpoint asked is behind the
    // one the tick has it from. None is of a block after it, whose balance would be right with the hold gone.
    const leftNow = chain.budgetLeft.bind(chain);
    const budgetLeft = vi.fn(async () => 700n).mockImplementationOnce(async () => {
      await fixture.landAll();
      await gateway.tick();
      return 700n;
    });
    const verifyCanonical = vi.fn(async () => {});
    vi.spyOn(chain, 'budgetLeft').mockImplementation(budgetLeft);
    const snapshot = vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () =>
      ({ budgetLeft, budgetUsed: async () => 0n, nonceWord: async () => 0n, verifyCanonical }));
    const send = vi.spyOn(fixture.gatewayDeps, 'send');
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' }, left: '545' });
    expect(send).not.toHaveBeenCalled();
    // The tick let the hold go as the receipt landed, and no read failed or was thrown away.
    expect([gateway.heldValue(id, 0), await leftNow(id, 0)]).toEqual([0n, 580n]);
    expect(verifyCanonical).toHaveBeenCalledTimes(snapshot.mock.calls.length);
    expect(verifyCanonical).toHaveBeenCalled();
  });

  it.each([false, true])('checks a top-up after the metadata read (landed=%s)', async landed => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    if (landed) await fixture.landAll();
    const { chain, gateway } = fixture;
    await chain.approveServiceSubscriptionsWallet(500n);
    const metadata = chain.getBudgets.bind(chain);
    vi.spyOn(chain, 'getBudgets').mockImplementationOnce(async id => {
      const before = await metadata(id);
      await chain.topUpFromWallet(id, [{ ...before[0]!, value: landed ? 120n : 500n }], '0x' + 'ab'.repeat(32));
      return before;
    });
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe(landed ? '1000' : '880');
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe(landed ? '1000' : '1380');
  });

  it.each(['catalog', 'call', 'call too large'])('handles a top-up on an unused budget during the first %s', async path => {
    await fixture.setUp(600n);
    const { chain } = fixture;
    await chain.approveServiceSubscriptionsWallet(300n);
    const metadata = chain.getBudgets.bind(chain);
    vi.spyOn(chain, 'getBudgets').mockImplementationOnce(async id => {
      const before = await metadata(id);
      await chain.topUpFromWallet(id, [{ ...before[0]!, value: 300n }], '0x' + 'ab'.repeat(32));
      return before;
    });
    const send = vi.spyOn(fixture.gatewayDeps, 'send');
    if (path === 'catalog') {
      expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('600');
    } else if (path === 'call') {
      expect((await fixture.call()).status).toBe(200);
      expect(send).toHaveBeenCalledOnce();
    } else {
      // It may cost 860: over 95% of the 900 funded by now, though not over what the balance read and the 600 funded before leave.
      expect(await fixture.call({ ...CHAT, max_tokens: 44 })).toMatchObject({ status: 402, body: { error: { code: 'soft_ceiling' }, left: '855' } });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('discards a generous balance invalidated by the nonce read before dispatching a paid request', async () => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    const nonceWord = vi.fn().mockRejectedValue(new SettlementChanged('fork'));
    const send = vi.spyOn(fixture.gatewayDeps, 'send');
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValueOnce({
      budgetLeft: async () => 2_000n, budgetUsed: async () => 120n, verifyCanonical: async () => {}, nonceWord,
    }).mockResolvedValue({
      budgetLeft: async () => 500n, budgetUsed: async () => 500n, verifyCanonical: async () => {}, nonceWord: async () => 0n,
    });
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' } });
    expect(nonceWord).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps nonconsecutive budget indices attached to the returned coverage', async () => {
    await fixture.setUp(1_000n);
    const budgetLeft = vi.fn(async (_id: string, index: number) => BigInt(index * 10));
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValue({
      budgetLeft, budgetUsed: async (_id, index) => BigInt(index), verifyCanonical: async () => {}, nonceWord: async () => 0n,
    });
    const { epoch } = await fixture.chain.getEpochTimes();
    const result = await fixture.gateway.availableBudgets(epoch, 'subscription', [
      { index: 9, value: 99n }, { index: 4, value: 44n },
    ]);
    expect(budgetLeft).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject([{ index: 9, covered: 90n, funded: 99n }, { index: 4, covered: 40n, funded: 44n }]);
  });

  it('reads the balances again when one is from before a top-up it was listed with, and counts what each has used either way', async () => {
    const other = 'urn:test:model:second';
    await fixture.setUp(1_000n, [MODEL, other]);
    for (const model of [MODEL, other]) expect((await fixture.call({ ...CHAT, model })).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    const { chain, gateway, seller } = fixture;
    const { epoch } = await chain.getEpochTimes();
    const id = subscriptionIdOf(NODE.address, epoch);
    const before = await blocksOf(chain)(id, seller.gate.identityId);
    await chain.approveServiceSubscriptionsWallet(500n);
    await chain.topUpFromWallet(id, [{ ...(await chain.getBudgets(id))[0]!, value: 500n }], '0x' + 'ab'.repeat(32));
    const listed = (await chain.getBudgets(id)).map(({ value }, index) => ({ index, value }));
    const snapshot = vi.spyOn(chain, 'settlementSnapshot');
    const covered = async () => (await gateway.availableBudgets(epoch, id, listed)).map(budget => budget.covered);
    snapshot.mockResolvedValueOnce(before);
    expect(await covered()).toEqual([1_380n, 880n]);
    expect(snapshot).toHaveBeenCalledTimes(2);
    // No endpoint has the top-up yet.
    snapshot.mockResolvedValue(before);
    expect(await covered()).toEqual([880n, 880n]);
    expect(snapshot).toHaveBeenCalledTimes(5);
  });

  it.each([new SettlementChanged('fork'), new ChainRpcTransportError('RPC_TIMEOUT', 'offline')])('restarts an unverifiable nonce read (%s)', async failure => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    const { chain } = fixture;
    const verifyCanonical = vi.fn().mockRejectedValue(failure);
    vi.spyOn(chain, 'settlementSnapshot').mockResolvedValueOnce({
      budgetLeft: async () => 2_000n, budgetUsed: async () => 120n, verifyCanonical,
      nonceWord: async () => { throw new Error('noncanonical block'); },
    }).mockResolvedValue({
      verifyCanonical: async () => {}, budgetLeft: async () => 500n, budgetUsed: async () => 500n, nonceWord: async () => 0n,
    });
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' } });
    expect(verifyCanonical).toHaveBeenCalledOnce();
  });

  it.each([[250n, 250n], [300n, 250n], [250n, 300n]])('counts a call seen landed in an unpinned balance, at the most spent of %s and then %s', async (first, last) => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    await fixture.gateway.tick();
    const { chain } = fixture;
    Object.assign(chain, { settlementSnapshot: undefined });
    vi.spyOn(chain, 'budgetLeft').mockResolvedValue(750n);
    const spend = vi.spyOn(chain, 'budgetUsed').mockResolvedValue(last);
    const nonces = vi.spyOn(chain, 'nonceWord').mockResolvedValue((1n << 256n) - 1n);
    spend.mockResolvedValueOnce(first);
    // 750 left and 250 used are its 1,000. Reads that do not add up refuse nothing for good.
    const agree = first === 250n && last === 250n;
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe(agree ? '750' : '700');
    spend.mockResolvedValueOnce(first);
    expect(body(await fixture.call({ ...CHAT, max_tokens: 40 }))).toMatchObject(agree ? { error: { code: 'soft_ceiling' }, left: '700' } : { error: { code: 'gateway_busy' } });
    expect(nonces).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses only bound storage when live storage has rotated (rotated=%s)', async rotated => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    const { chain } = fixture;
    const unrelated = vi.spyOn(chain, 'budgetUsed').mockResolvedValue(rotated ? 400n : 120n);
    Object.assign(chain, {
      settlementSnapshot: undefined,
      settlementBalances: async () => ({ budgetLeft: async () => 880n, budgetUsed: async () => 120n }),
    });
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('760');
    expect((await fixture.call()).status).toBe(200);
    expect(unrelated).not.toHaveBeenCalled();
  });

  it.each([false, true])('recognizes a top-up and retains an unreleased hold (retry unavailable=%s)', async unavailable => {
    const run = async (amount: bigint) => {
      const sample = await createGatewayFixture();
      try {
        await sample.setUp(700n);
        expect((await sample.call()).status).toBe(200);
        const { chain } = sample;
        await chain.approveServiceSubscriptionsWallet(amount);
        const metadata = chain.getBudgets.bind(chain);
        vi.spyOn(chain, 'getBudgets').mockImplementationOnce(async id => {
          const before = await metadata(id);
          await chain.topUpFromWallet(id, [{ ...before[0]!, value: amount }], '0x' + 'ab'.repeat(32));
          return before;
        });
        const open = vi.spyOn(chain, 'settlementSnapshot').mockRejectedValueOnce(unsupported);
        if (unavailable) open.mockRejectedValue(unsupported);
        return await sample.call();
      } finally {
        await sample.close();
      }
    };
    const success = await run(200n);
    expect(success.status).toBe(200);
    expect(body(success).marketplace.budgetLeft).toBe('660');
    expect(body(await run(50n))).toMatchObject({ error: { code: 'soft_ceiling' }, left: '592' });
  });

  it('admits the next affordable call after both receipts land on a numbered retry', async () => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    await fixture.gateway.tick();
    const { chain } = fixture;
    const open = chain.settlementSnapshot!.bind(chain);
    vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async evidence => {
      if (evidence !== 'number') throw unsupported;
      return open(evidence);
    });
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('760');
    expect((await fixture.call()).status).toBe(200);
  });

  it('credits only the released call when a numbered reader sees both receipts', async () => {
    await fixture.setUp(1_000n);
    const { chain, gateway } = fixture;
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    await gateway.look();
    expect((await fixture.call()).status).toBe(200);
    vi.mocked(chain.getEpochTimes).mockRestore();
    fixture.laterBy(62);
    await fixture.landAll();
    const open = chain.settlementSnapshot!.bind(chain);
    vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async evidence => {
      if (evidence !== 'number') throw unsupported;
      return open(evidence);
    });
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('640');
    // Before a call is refused for that, the gateway looks which others landed, and has both released.
    expect((await fixture.call()).status).toBe(200);
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('640');
  });

  it('applies the funded ceiling from the same block as a landed charge offset by a top-up', async () => {
    await fixture.setUp(700n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    const { chain } = fixture;
    await chain.approveServiceSubscriptionsWallet(120n);
    const metadata = chain.getBudgets.bind(chain);
    vi.spyOn(chain, 'getBudgets').mockImplementationOnce(async id => {
      const before = await metadata(id);
      await chain.topUpFromWallet(id, [{ ...before[0]!, value: 120n }], '0x' + 'ab'.repeat(32));
      return before;
    });
    const answer = await fixture.call();
    expect(answer.status).toBe(200);
    expect(body(answer).marketplace.budgetLeft).toBe('580');
  });

  it.each([false, true])('checks released receipts against a fallback balance (lagging=%s)', async lagging => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    const { chain, gateway } = fixture;
    await gateway.look();
    const open = chain.settlementSnapshot!.bind(chain);
    vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async evidence => {
      if (evidence !== 'number') throw unsupported;
      return lagging ? {
        verifyCanonical: async () => {}, budgetLeft: async () => 750n, budgetUsed: async () => 250n, nonceWord: async () => 0n,
      } : open(evidence);
    });
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe(lagging ? '630' : '880');
    expect((await fixture.call()).status).toBe(lagging ? 402 : 200);
  });

  it('uses both reads from the selected snapshot as settlement advances', async () => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    expect((await fixture.call()).status).toBe(200);
    vi.mocked(fixture.chain.getEpochTimes).mockRestore();
    fixture.laterBy(62);
    const budgetLeft = vi.fn().mockResolvedValue(880n);
    const nonceWord = vi.fn().mockResolvedValue(1n);
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockImplementationOnce(async () => {
      await fixture.landAll();
      return { budgetLeft, nonceWord, budgetUsed: async () => 120n, verifyCanonical: async () => {} };
    });
    const response = await fixture.call();
    expect(response.status, JSON.stringify(body(response))).toBe(200);
    expect(body(response).marketplace.budgetLeft).toBe('640');
    expect(budgetLeft).toHaveBeenCalledTimes(1);
    expect(nonceWord).toHaveBeenCalledTimes(1);
  });

  it('accounts for the last tick when the next endpoint still sees the pre-landing balance', async () => {
    await fixture.setUp(700n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    await fixture.gateway.look();
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValue({
      verifyCanonical: async () => {}, budgetLeft: async () => 700n, budgetUsed: async () => 0n, nonceWord: async () => 0n,
    });
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' } });
  });

  it('keeps all holds if the snapshot balance is unavailable or unsupported', async () => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    const nonceWord = vi.fn();
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValueOnce({
      verifyCanonical: async () => {}, budgetUsed: async () => 0n, budgetLeft: vi.fn().mockRejectedValue(new SettlementUnreadable('all are behind that block', true)), nonceWord,
    }).mockRejectedValue(unsupported);
    for (let i = 0; i < 2; i++) expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('760');
    expect(nonceWord).not.toHaveBeenCalled();
  });

  it('retries the catalog if a new call replaces an equally sized landed hold', async () => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    const snapshot = await fixture.chain.settlementSnapshot!();
    const read = snapshot.nonceWord;
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValueOnce({
      ...snapshot,
      nonceWord: async (...args) => {
        const bits = await read(...args);
        await fixture.gateway.look();
        expect((await fixture.call()).status).toBe(200);
        return bits;
      },
    });
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('760');
  });

  it('counts in the catalog a call added during each of its reads, the last one too', async () => {
    await fixture.setUp(3_000n);
    expect((await fixture.call()).status).toBe(200);
    const open = fixture.chain.settlementSnapshot!.bind(fixture.chain);
    let calling = false;
    let reads = 0;
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockImplementation(async () => {
      const snapshot = await open();
      // The read a call makes itself is left as it is.
      if (calling) return snapshot;
      return { ...snapshot, budgetLeft: async (...args) => {
        const left = await snapshot.budgetLeft(...args);
        calling = true;
        expect((await fixture.call()).status).toBe(200);
        calling = false;
        reads++;
        return left;
      } };
    });
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('2520');
    expect(reads).toBe(3);
  });

  it('counts holds conservatively when the nonce lookup is unavailable', async () => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    const open = fixture.chain.settlementSnapshot!.bind(fixture.chain);
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockImplementation(async () => ({
      ...await open(), nonceWord: vi.fn().mockRejectedValue(new Error('RPC timeout')),
    }));
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('760');
    expect((await fixture.call()).status).toBe(200);
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'gateway_busy' } });
  });

  it('deducts a reservation recorded during the service detail balance read', async () => {
    await fixture.setUp(1_000n);
    const view = await fixture.chain.settlementSnapshot!();
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValueOnce({ ...view, budgetLeft: async (...args) => {
      const before = await view.budgetLeft(...args);
      expect((await fixture.call()).status).toBe(200);
      return before;
    } });
    expect(await serviceDetailView(fixture.gateway, SERVICE)).toMatchObject({ covered: { left: '880' } });
  });

  it('reads a shared nonce word once for catalog coverage across budgets', async () => {
    const other = 'urn:test:model:second';
    await fixture.setUp(1_000n, [MODEL, other]);
    expect((await fixture.call()).status).toBe(200);
    expect((await fixture.call({ ...CHAT, model: other })).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    expect((await fixture.call()).status).toBe(200);
    const snapshot = await fixture.chain.settlementSnapshot!();
    const words = vi.spyOn(snapshot, 'nonceWord');
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValue(snapshot);
    const { services } = await catalogView(fixture.gateway);
    expect(words).toHaveBeenCalledTimes(1);
    expect(services.find(s => s.serviceId === SERVICE)?.covered?.left).toBe('760');
    expect(services.find(s => s.serviceId === serviceIdOf(other))?.covered?.left).toBe('880');
  });

  it('deducts a released charge missing from a partially spent snapshot', async () => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    await fixture.gateway.look();
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValue({
      verifyCanonical: async () => {}, budgetLeft: async () => 750n, budgetUsed: async () => 250n, nonceWord: async () => 0n,
    });
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('630');
    const send = vi.spyOn(fixture.gatewayDeps, 'send');
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' } });
    expect(send).not.toHaveBeenCalled();
  });

  it('charges a landed unanswered call at its actual cost and adjusts a late receipt', async () => {
    await fixture.setUp(1_000n);
    const send = fixture.gatewayDeps.send;
    let resume!: () => void;
    let ready!: () => void;
    const holding = new Promise<void>(resolve => { resume = resolve; });
    const answered = new Promise<void>(resolve => { ready = resolve; });
    vi.spyOn(fixture.gatewayDeps, 'send').mockImplementationOnce(async (...args) => {
      const answer = await send(...args);
      ready();
      await holding;
      return answer;
    });
    const pending = fixture.call();
    await answered;
    try {
      fixture.laterBy(31);
      await fixture.landAll();
      await fixture.gateway.look();
      expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('880');
      vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValue({
        verifyCanonical: async () => {}, budgetLeft: async () => 1_000n, budgetUsed: async () => 0n, nonceWord: async () => 0n,
      });
      expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('380');
    } finally {
      resume();
    }
    expect((await pending).status).toBe(200);
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('880');
  });

  it('says no more is left than an unpinned balance has, once the receipt of a call seen landed comes late', async () => {
    await fixture.setUp(2_000n);
    let resume!: () => void;
    let served!: () => void;
    const holding = new Promise<void>(resolve => { resume = resolve; });
    const answered = new Promise<void>(resolve => { served = resolve; });
    fixture.behavior.carry = async (_message, serve) => {
      const answer = await serve();
      served();
      await holding;
      return answer;
    };
    const late = fixture.call();
    await answered;
    fixture.laterBy(31);
    await fixture.landAll();
    await fixture.gateway.look();
    // 700 used: what the late call cost, and 580 this node knows nothing of.
    Object.assign(fixture.gatewayChain, {
      settlementSnapshot: undefined,
      settlementBalances: async () => ({ budgetLeft: async () => 1_300n, budgetUsed: async () => 700n }),
    });
    fixture.behavior.carry = async (_message, serve) => {
      resume();
      expect((await late).status).toBe(200);
      return serve();
    };
    // Less what this one cost.
    expect(body(await fixture.call()).marketplace.budgetLeft).toBe('1180');
  });
});
