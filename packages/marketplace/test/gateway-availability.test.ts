import { describe, expect, it, vi } from 'vitest';
import { catalogView, serviceDetailView, serviceIdOf } from '../src/index.js';

import {
  MODEL, SERVICE, CHAT, chain, gateway, gatewayDeps, call, body, setUp, laterBy, landAll,
} from './gateway-fixture.js';

describe('settlement availability', () => {
  it('does not pair the pre-landing balance with holds released during a tick', async () => {
    await setUp(700n);
    expect((await call()).status).toBe(200);
    laterBy(31);
    const read = chain.budgetLeft.bind(chain);
    vi.spyOn(chain, 'budgetLeft').mockImplementationOnce(async (...args) => {
      const before = await read(...args);
      await landAll();
      await gateway.tick();
      return before;
    });
    const send = vi.spyOn(gatewayDeps, 'send');
    expect(body(await call())).toMatchObject({ error: { code: 'soft_ceiling' } });
    expect(send).not.toHaveBeenCalled();
  });

  it('uses both reads from the selected snapshot as settlement advances', async () => {
    await setUp(1_000n);
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    expect((await call()).status).toBe(200);
    vi.mocked(chain.getEpochTimes).mockRestore();
    laterBy(62);
    const budgetLeft = vi.fn().mockResolvedValue(880n);
    const nonceWord = vi.fn().mockResolvedValue(1n);
    vi.spyOn(chain, 'settlementSnapshot').mockImplementationOnce(async () => {
      await landAll();
      return { budgetLeft, nonceWord };
    });
    const response = await call();
    expect(response.status, JSON.stringify(body(response))).toBe(200);
    expect(body(response).marketplace.budgetLeft).toBe('640');
    expect(budgetLeft).toHaveBeenCalledTimes(1);
    expect(nonceWord).toHaveBeenCalledTimes(1);
  });

  it('accounts for the last tick when the next endpoint still sees the pre-landing balance', async () => {
    await setUp(700n);
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    await gateway.look();
    vi.spyOn(chain, 'budgetLeft').mockResolvedValue(700n);
    expect(body(await call())).toMatchObject({ error: { code: 'soft_ceiling' } });
  });

  it('keeps all holds if the snapshot balance is unavailable or unsupported', async () => {
    await setUp(1_000n);
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    const nonceWord = vi.fn();
    vi.spyOn(chain, 'settlementSnapshot').mockResolvedValueOnce({
      budgetLeft: vi.fn().mockRejectedValue(new Error('unknown block')), nonceWord,
    }).mockRejectedValueOnce(new Error('no snapshot'));
    for (let i = 0; i < 2; i++) expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('760');
    expect(nonceWord).not.toHaveBeenCalled();
  });

  it('retries the catalog if a new call replaces an equally sized landed hold', async () => {
    await setUp(1_000n);
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    const snapshot = await chain.settlementSnapshot!();
    const read = snapshot.nonceWord;
    vi.spyOn(chain, 'settlementSnapshot').mockResolvedValueOnce({
      ...snapshot,
      nonceWord: async (...args) => {
        const bits = await read(...args);
        await gateway.look();
        expect((await call()).status).toBe(200);
        return bits;
      },
    });
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('760');
  });

  it('counts holds conservatively when the nonce lookup is unavailable', async () => {
    await setUp(1_000n);
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    vi.spyOn(chain, 'nonceWord').mockRejectedValue(new Error('RPC timeout'));
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('760');
    expect((await call()).status).toBe(200);
    expect(body(await call())).toMatchObject({ error: { code: 'soft_ceiling' } });
  });

  it('deducts a reservation recorded during the service detail balance read', async () => {
    await setUp(1_000n);
    const read = chain.budgetLeft.bind(chain);
    vi.spyOn(chain, 'budgetLeft').mockImplementationOnce(async (...args) => {
      const before = await read(...args);
      expect((await call()).status).toBe(200);
      return before;
    });
    expect(await serviceDetailView(gateway, SERVICE)).toMatchObject({ covered: { left: '880' } });
  });

  it('reads a shared nonce word once for catalog coverage across budgets', async () => {
    const other = 'urn:test:model:second';
    await setUp(1_000n, [MODEL, other]);
    expect((await call()).status).toBe(200);
    expect((await call({ ...CHAT, model: other })).status).toBe(200);
    laterBy(31);
    await landAll();
    expect((await call()).status).toBe(200);
    const words = vi.spyOn(chain, 'nonceWord');
    const { services } = await catalogView(gateway);
    expect(words).toHaveBeenCalledTimes(1);
    expect(services.find(s => s.serviceId === SERVICE)?.covered?.left).toBe('760');
    expect(services.find(s => s.serviceId === serviceIdOf(other))?.covered?.left).toBe('880');
  });

  it('deducts a released charge missing from a partially spent snapshot', async () => {
    await setUp(1_000n);
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    await gateway.look();
    vi.spyOn(chain, 'settlementSnapshot').mockResolvedValue({
      budgetLeft: async () => 750n, nonceWord: async () => 0n,
    });
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('630');
    const send = vi.spyOn(gatewayDeps, 'send');
    expect(body(await call())).toMatchObject({ error: { code: 'soft_ceiling' } });
    expect(send).not.toHaveBeenCalled();
  });

  it('charges a landed unanswered call at its actual cost and adjusts a late receipt', async () => {
    await setUp(1_000n);
    const send = gatewayDeps.send;
    let resume!: () => void;
    let ready!: () => void;
    const holding = new Promise<void>(resolve => { resume = resolve; });
    const answered = new Promise<void>(resolve => { ready = resolve; });
    vi.spyOn(gatewayDeps, 'send').mockImplementationOnce(async (...args) => {
      const answer = await send(...args);
      ready();
      await holding;
      return answer;
    });
    const pending = call();
    await answered;
    try {
      laterBy(31);
      await landAll();
      await gateway.look();
      expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('880');
      vi.spyOn(chain, 'budgetLeft').mockResolvedValue(1_000n);
      expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('380');
    } finally {
      resume();
    }
    expect((await pending).status).toBe(200);
    expect((await catalogView(gateway)).services[0]!.covered?.left).toBe('880');
  });
});
