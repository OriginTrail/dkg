import { SettlementChanged } from '@origintrail-official/dkg-chain';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogView, serviceDetailView, serviceIdOf } from '../src/index.js';

import { MODEL, SERVICE, CHAT, body, createGatewayFixture } from './gateway-fixture.js';
let fixture: Awaited<ReturnType<typeof createGatewayFixture>>;
beforeEach(async () => { fixture = await createGatewayFixture(); return fixture.close; });

describe('settlement availability', () => {
  it('does not pair the pre-landing balance with holds released during a tick', async () => {
    await fixture.setUp(700n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    const snapshot = await fixture.chain.settlementSnapshot!();
    vi.spyOn(fixture.chain, 'settlementSnapshot').mockResolvedValueOnce({
      ...snapshot,
      async budgetLeft(...args) {
        const before = await snapshot.budgetLeft(...args);
        await fixture.landAll();
        await fixture.gateway.tick();
        return before;
      },
    });
    const send = vi.spyOn(fixture.gatewayDeps, 'send');
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' }, left: '545' });
    expect(send).not.toHaveBeenCalled();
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

  it.each(['catalog', 'call'])('handles a top-up on an unused budget during the first %s', async path => {
    await fixture.setUp(600n);
    const { chain } = fixture;
    await chain.approveServiceSubscriptionsWallet(300n);
    const metadata = chain.getBudgets.bind(chain);
    vi.spyOn(chain, 'getBudgets').mockImplementationOnce(async id => {
      const before = await metadata(id);
      await chain.topUpFromWallet(id, [{ ...before[0]!, value: 300n }], '0x' + 'ab'.repeat(32));
      return before;
    });
    if (path === 'catalog') expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('600');
    else expect((await fixture.call()).status).toBe(200);
  });

  it.each([new SettlementChanged('fork'), new Error('offline')])('restarts an unverifiable nonce read (%s)', async failure => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    const { chain } = fixture;
    const verifyCanonical = vi.fn().mockRejectedValue(failure);
    vi.spyOn(chain, 'settlementSnapshot').mockResolvedValue({
      budgetLeft: async () => 2_000n, budgetUsed: async () => 120n, verifyCanonical,
      nonceWord: async () => { throw new Error('noncanonical block'); },
    });
    vi.spyOn(chain, 'confirmedSettlement').mockResolvedValue({
      budgetLeft: async () => 500n, budgetUsed: async () => 500n, nonceWord: async () => 0n,
    });
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' } });
    expect(verifyCanonical).toHaveBeenCalledOnce();
  });

  it.each([250n, 300n])('retains released charges on unpinned reads with initial spend %s', async first => {
    await fixture.setUp(1_000n);
    expect((await fixture.call()).status).toBe(200);
    fixture.laterBy(31);
    await fixture.landAll();
    await fixture.gateway.tick();
    const { chain } = fixture;
    Object.assign(chain, { settlementSnapshot: undefined, confirmedSettlement: undefined });
    vi.spyOn(chain, 'budgetLeft').mockResolvedValue(750n);
    const spend = vi.spyOn(chain, 'budgetUsed').mockResolvedValue(250n);
    const nonces = vi.spyOn(chain, 'nonceWord').mockResolvedValue((1n << 256n) - 1n);
    spend.mockResolvedValueOnce(first);
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe(first === 250n ? '630' : '580');
    spend.mockResolvedValueOnce(first);
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' }, left: first === 250n ? '580' : '530' });
    expect(nonces).not.toHaveBeenCalled();
  });

  it.each([false, true])('recognizes a top-up while preserving an unreleased hold (retry unavailable=%s)', async unavailable => {
    await fixture.setUp(700n);
    expect((await fixture.call()).status).toBe(200);
    const { chain } = fixture;
    await chain.approveServiceSubscriptionsWallet(200n);
    const metadata = chain.getBudgets.bind(chain);
    vi.spyOn(chain, 'getBudgets').mockImplementationOnce(async id => {
      const before = await metadata(id);
      await chain.topUpFromWallet(id, [{ ...before[0]!, value: 200n }], '0x' + 'ab'.repeat(32));
      return before;
    });
    vi.spyOn(chain, 'settlementSnapshot').mockRejectedValue(new Error('unsupported'));
    if (unavailable) vi.spyOn(chain, 'confirmedSettlement').mockRejectedValue(new Error('unsupported'));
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
    vi.spyOn(chain, 'settlementSnapshot').mockRejectedValue(new Error('unsupported'));
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('640');
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' } });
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
    vi.spyOn(chain, 'settlementSnapshot').mockRejectedValue(new Error('EIP-1898 unsupported'));
    if (lagging) vi.spyOn(chain, 'confirmedSettlement').mockResolvedValue({
      budgetLeft: async () => 750n, budgetUsed: async () => 250n, nonceWord: async () => 0n,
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
      return { budgetLeft, nonceWord };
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
      budgetLeft: async () => 700n, budgetUsed: async () => 0n, nonceWord: async () => 0n,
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
      budgetLeft: vi.fn().mockRejectedValue(new Error('unknown block')), nonceWord,
    }).mockRejectedValueOnce(new Error('no snapshot'));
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
    expect(body(await fixture.call())).toMatchObject({ error: { code: 'soft_ceiling' } });
  });

  it('deducts a reservation recorded during the service detail balance read', async () => {
    await fixture.setUp(1_000n);
    const read = fixture.chain.budgetLeft.bind(fixture.chain);
    vi.spyOn(fixture.chain, 'budgetLeft').mockImplementationOnce(async (...args) => {
      const before = await read(...args);
      expect((await fixture.call()).status).toBe(200);
      return before;
    });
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
      budgetLeft: async () => 750n, nonceWord: async () => 0n,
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
        budgetLeft: async () => 1_000n, budgetUsed: async () => 0n, nonceWord: async () => 0n,
      });
      expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('380');
    } finally {
      resume();
    }
    expect((await pending).status).toBe(200);
    expect((await catalogView(fixture.gateway)).services[0]!.covered?.left).toBe('880');
  });
});
