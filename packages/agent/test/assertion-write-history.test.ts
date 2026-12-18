import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet, ZeroAddress } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { MemoryLayer } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/dkg-agent.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';

const agents: DKGAgent[] = [];
afterEach(async () => { await Promise.all(agents.splice(0).map((agent) => agent.stop())); });

async function startAgent(kaNumberAllocator = makeTestKaNumberAllocator()) {
  const wallet = Wallet.createRandom();
  const chain = new MockChainAdapter('mock:31337', wallet.address);
  chain.setMockACKSigner(wallet);
  const agent = await DKGAgent.create({
    name: 'WriteHistory', listenHost: '127.0.0.1', listenPort: 0, nodeRole: 'edge',
    chainConfig: { rpcUrl: 'http://127.0.0.1:0', hubAddress: ZeroAddress, operationalKeys: [wallet.privateKey] },
    chainAdapter: chain, kaNumberAllocator,
    rfc64CatalogActivation: { enabled: false },
  });
  agents.push(agent);
  await agent.start();
  return { agent, address: wallet.address };
}

describe('write activities in assertion history', () => {
  it('recovers once with the stored spelling and never promotes a different wallet', async () => {
    const { agent, address } = await startAgent();
    const ops = agent.assertion;
    const draftAuthor = address.toLowerCase();
    const recovery = (author: string) => Object.assign(new Error('retry promotion'),
      { code: 'KA_PROMOTE_RECOVERY_REQUIRED', draftAuthor: author });
    const calls: string[] = [];
    let blocked = true;
    let owner = draftAuthor;
    const replace = vi.spyOn(agent.publisher, 'assertionReplacePublicDraft').mockImplementation(async (_cg, _name, _author, rows) => {
      calls.push(blocked ? 'blocked' : 'staged ' + rows[0]!.object);
      if (blocked) throw recovery(owner);
      return { agentAddress: owner };
    });
    const promote = vi.spyOn(ops, 'promote').mockImplementation(async (_cg, _name, opts) => {
      expect(opts?.agentAddress).toBe(draftAuthor);
      calls.push(blocked ? 'recovered' : 'promoted');
      blocked = false;
      return undefined as never;
    });
    const getter = vi.spyOn(agent, 'assertion', 'get').mockReturnValue(ops);
    try {
      const previous = [{ subject: 'urn:test:offer', predicate: 'urn:test:price', object: '"1"', graph: '' }];
      const next = [{ ...previous[0]!, object: '"2"' }];
      const stage = () => ops.replaceAndPromotePublicDraft('graph', 'offer-a', next, previous);
      await expect(stage()).resolves.toEqual({ agentAddress: draftAuthor });
      expect(replace).toHaveBeenCalledTimes(2);
      for (const n of [1, 2]) {
        expect(promote).toHaveBeenNthCalledWith(n, 'graph', 'offer-a', { agentAddress: draftAuthor });
        expect(replace).toHaveBeenNthCalledWith(n, 'graph', 'offer-a', address, next, previous, expect.any(Function), expect.any(Symbol));
      }
      expect(calls).toEqual(['blocked', 'recovered', 'staged "2"', 'promoted']);
      blocked = true;
      owner = ZeroAddress;
      await expect(stage()).rejects.toThrow('retry promotion');
      expect(promote).toHaveBeenCalledTimes(2);
      owner = draftAuthor;
      blocked = false;
      promote.mockRejectedValueOnce(recovery(owner)).mockRejectedValueOnce(recovery(owner));
      await expect(stage()).rejects.toThrow('retry promotion');
      expect(promote).toHaveBeenCalledTimes(4);
      expect(replace).toHaveBeenCalledTimes(4);
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      promote.mockImplementationOnce(async () => { await held; return undefined as never; });
      const first = stage();
      await vi.waitFor(() => expect(promote).toHaveBeenCalledTimes(5));
      const queued = [{ ...next[0]!, object: '"3"' }];
      const second = ops.replaceAndPromotePublicDraft('graph', 'offer-a', queued);
      queued[0]!.object = '"4"';
      await new Promise(resolve => setImmediate(resolve));
      try { expect(replace).toHaveBeenCalledTimes(5); } finally { release(); }
      await Promise.all([first, second]);
      expect(calls.slice(-3)).toEqual(['staged "2"', 'staged "3"', 'promoted']);
    } finally {
      getter.mockRestore();
      replace.mockRestore();
    }
  });

  it('reserves a peer-owned first listing in the publisher signer lane and reuses the KA', async () => {
    const allocator = makeTestKaNumberAllocator();
    const { agent, address } = await startAgent(allocator);
    const cg = 'peer-offer';
    await agent.createContextGraph({ id: cg, name: cg });
    Reflect.set(agent, 'defaultAgentAddress', undefined);
    const quad = { subject: 'urn:test:offer', predicate: 'urn:test:price', object: '"41"', graph: '' };
    const before = allocator.peekKaId(address);
    const stage = agent.assertion;
    expect(await stage.replacePublicDraft(cg, 'offer', [quad])).toEqual({ agentAddress: agent.peerId });
    const ual = (await stage.history(cg, 'offer'))?.reservedUal;
    expect(ual?.toLowerCase()).toContain(address.toLowerCase());
    await stage.replacePublicDraft(cg, 'offer', [{ ...quad, object: '"42"' }], [quad]);
    expect((await stage.history(cg, 'offer'))?.reservedUal).toBe(ual);
    expect(allocator.peekKaId(address)).toBe(before + 1n);
  });

  it('allocates once and replaces the entire public draft on the same asset', async () => {
    const allocator = makeTestKaNumberAllocator();
    const { agent, address } = await startAgent(allocator);
    const cg = 'offer-draft';
    await agent.createContextGraph({ id: cg, name: cg });
    const quad = { subject: 'urn:test:offer', predicate: 'urn:test:price', object: '"42"', graph: '' };
    const peek = () => allocator.peekKaId(address);
    const before = peek();
    await agent.assertion.replacePublicDraft(cg, 'offer', [quad]);
    expect(peek()).toBe(before + 1n);
    const ual = (await agent.assertion.history(cg, 'offer'))?.reservedUal;
    expect(ual).toBeTruthy();
    const updated = { ...quad, object: '"43"' };
    await agent.assertion.replacePublicDraft(cg, 'offer', [updated], [quad]);
    expect((await agent.assertion.history(cg, 'offer'))?.reservedUal).toBe(ual);
    expect(peek()).toBe(before + 1n);
    expect(await agent.assertion.query(cg, 'offer')).toEqual([updated]);
  });

  it.each([undefined, 'science'])('returns a supported WM activity without changing lifecycle state: %s', async (subGraphName) => {
    const { agent } = await startAgent();
    const cg = 'write-history';
    await agent.createContextGraph({ id: cg, name: cg });
    if (subGraphName) await agent.createSubGraph(cg, subGraphName);
    await agent.assertion.create(cg, 'draft', { subGraphName });
    await agent.assertion.write(cg, 'draft', [{ subject: 'urn:history:item', predicate: 'http://schema.org/name', object: '"Written"' }], { subGraphName });
    const history = await agent.assertion.history(cg, 'draft', { subGraphName });
    expect(history).toMatchObject({ state: 'created', memoryLayer: MemoryLayer.WorkingMemory });
    expect(history?.events.map((event) => event.type).sort()).toEqual(['created', 'written']);
    expect(history?.events.find((event) => event.type === 'written')).toMatchObject({
      fromLayer: MemoryLayer.WorkingMemory, toLayer: MemoryLayer.WorkingMemory,
    });
    expect(await agent.assertion.query(cg, 'draft', { subGraphName })).toHaveLength(1);
  });
});
