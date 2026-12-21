// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 publisher-list management on the agent: who may change a graph's
 * list, which keys a change sends, the cap, and the errors that name what is
 * missing. Runs the methods against a stand-in agent and chain; the Hardhat
 * proof in context-graph-publisher-list.e2e.test.ts runs them on the chain.
 */
import { describe, expect, it, vi } from 'vitest';
import { InvalidContextGraphPublishersError } from '@origintrail-official/dkg-chain';
import { PUBLISHER_LISTS_UNSUPPORTED, PublisherListAgentMethods } from '../src/dkg-agent-publisher-list.js';

const A = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const B = '0x2546BcD3c84621e976D8185a91A922aE77ECEc30';
const C = '0xbDA5747bFD65F08deb54cb465eB87D40e51B197E';
const CURATOR = '0xdD2FD4581271e230360230F9337D5c0430Bf44C0';
const methods = PublisherListAgentMethods.prototype;

function addressN(n: number): string {
  return `0x${(n + 1).toString(16).padStart(40, '0')}`;
}

function standIn(opts: { list?: string[] | undefined; onChainId?: string | null; chain?: unknown; curatorError?: Error } = {}) {
  const chain = opts.chain ?? {
    getContextGraphPublishers: vi.fn(async () => ('list' in opts ? opts.list : [A])),
    changeContextGraphPublishers: vi.fn(async () => ({ hash: '0xfeed', blockNumber: 5, success: true, changed: [B] })),
  };
  const agent = {
    chain,
    getContextGraphOnChainId: vi.fn(async () => ('onChainId' in opts ? opts.onChainId : '9')),
    assertContextGraphOwner: vi.fn(async () => {
      if (opts.curatorError) throw opts.curatorError;
    }),
    publisherListTarget: methods.publisherListTarget,
  };
  return { agent: agent as any, chain: chain as any };
}

const read = (agent: unknown) => methods.getContextGraphPublishers.call(agent as any, 'cg');
const change = (agent: unknown, kind: 'add' | 'remove', publishers: unknown) =>
  methods.changeContextGraphPublishers.call(agent as any, 'cg', kind, publishers, CURATOR);

describe('reading a publisher list', () => {
  it("reads the list by the graph's on-chain id", async () => {
    const { agent, chain } = standIn({ list: [A, B] });
    await expect(read(agent)).resolves.toEqual({ contextGraphId: 'cg', onChainId: '9', publishers: [A, B] });
    expect(chain.getContextGraphPublishers).toHaveBeenCalledWith(9n);
  });

  it('says when the network keeps no lists, and when the graph is not registered', async () => {
    await expect(read(standIn({ chain: {} }).agent)).rejects.toMatchObject({ code: PUBLISHER_LISTS_UNSUPPORTED });
    await expect(read(standIn({ list: undefined }).agent)).rejects.toMatchObject({
      code: PUBLISHER_LISTS_UNSUPPORTED,
      message: expect.stringMatching(/older than 10\.1\.0/),
    });
    await expect(read(standIn({ onChainId: null }).agent)).rejects.toMatchObject({
      code: 'CG_NOT_REGISTERED',
      message: 'Context graph "cg" is not registered on-chain, so it has no publisher list.',
    });
  });
});

describe('changing a publisher list', () => {
  it('reports receipt events and reads the list at the mined block', async () => {
    const { agent, chain } = standIn({ list: [A, B] });
    await expect(change(agent, 'add', [A.toLowerCase(), B])).resolves.toEqual({
      contextGraphId: 'cg', onChainId: '9', publishers: [A, B], changed: [B], txHash: '0xfeed',
    });
    expect(chain.changeContextGraphPublishers).toHaveBeenCalledWith(9n, 'add', [A, B]);
    expect(chain.getContextGraphPublishers).toHaveBeenCalledExactlyOnceWith(9n, 5);
    expect(agent.assertContextGraphOwner).toHaveBeenCalledWith('cg', CURATOR, 'change its publisher list');
  });

  it('includes a concurrent addition even if a lagging read only knows the key being removed', async () => {
    const { agent, chain } = standIn();
    chain.getContextGraphPublishers.mockImplementation(async (_: bigint, block?: number) => block === 5 ? [C] : [B]);
    await expect(change(agent, 'remove', [B.toLowerCase(), A])).resolves.toEqual({
      contextGraphId: 'cg', onChainId: '9', publishers: [C], changed: [B], txHash: '0xfeed',
    });
    expect(chain.changeContextGraphPublishers).toHaveBeenCalledWith(9n, 'remove', [B, A]);
  });

  it('preserves a confirmed transaction when the receipt block cannot be read', async () => {
    const { agent, chain } = standIn();
    chain.getContextGraphPublishers.mockRejectedValueOnce(new Error('unknown block'));
    await expect(change(agent, 'remove', [B])).resolves.toMatchObject({
      publishers: null, changed: [B], txHash: '0xfeed',
    });
    expect(chain.changeContextGraphPublishers).toHaveBeenCalledTimes(1);
  });

  it('checks the keys, then the curator, before it reads the chain', async () => {
    const { agent, chain } = standIn();
    await expect(change(agent, 'add', [])).rejects.toThrow(/at least one address/);
    await expect(change(agent, 'add', ['not-an-address'])).rejects.toBeInstanceOf(InvalidContextGraphPublishersError);
    expect(agent.assertContextGraphOwner).not.toHaveBeenCalled();
    expect(chain.getContextGraphPublishers).not.toHaveBeenCalled();
    expect(chain.changeContextGraphPublishers).not.toHaveBeenCalled();
    const notCurator = new Error('Only the context graph curator can change its publisher list for "cg".');
    const refused = standIn({ curatorError: notCurator });
    await expect(change(refused.agent, 'add', [B])).rejects.toBe(notCurator);
    expect(refused.agent.getContextGraphOnChainId).not.toHaveBeenCalled();
    expect(refused.chain.getContextGraphPublishers).not.toHaveBeenCalled();
    expect(refused.chain.changeContextGraphPublishers).not.toHaveBeenCalled();
  });

  it('submits a valid addition even if a lagging read still sees a full list', async () => {
    const full = Array.from({ length: 64 }, (_, i) => addressN(i));
    const after = [...full.slice(1), B];
    const { agent, chain } = standIn();
    chain.getContextGraphPublishers.mockImplementation(async (_: bigint, block?: number) => block === 5 ? after : full);
    await expect(change(agent, 'add', [B])).resolves.toMatchObject({ publishers: after, changed: [B] });
    expect(chain.changeContextGraphPublishers).toHaveBeenCalledWith(9n, 'add', [B]);
  });

  it('reports a reverted transaction as a failure', async () => {
    const { agent, chain } = standIn({ list: [A] });
    chain.changeContextGraphPublishers.mockResolvedValueOnce({ hash: '0xdead', blockNumber: 5, success: false });
    await expect(change(agent, 'add', [B])).rejects.toThrow(/transaction 0xdead reverted/);
  });

  it('passes on what the chain refuses', async () => {
    const { agent, chain } = standIn({ list: [A] });
    const notHeld = Object.assign(new Error('owned by another wallet'), { code: 'CONTEXT_GRAPH_OWNER_NOT_HELD' });
    chain.changeContextGraphPublishers.mockRejectedValueOnce(notHeld);
    await expect(change(agent, 'add', [B])).rejects.toBe(notHeld);
  });
});
