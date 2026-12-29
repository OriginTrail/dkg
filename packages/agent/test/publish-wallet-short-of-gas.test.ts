// SPDX-License-Identifier: Apache-2.0
/**
 * A direct publish on a node with several wallets, from the agent's own choice of the wallet to the
 * receipt. The agent, its publisher and the chain adapter are the real ones; what stands in for the
 * chain is chain/test/helpers/several-wallets-chain.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { DKGAgent } from '../src/dkg-agent.js';
import { PLENTY, PUBLISH_COST, severalWalletsChain } from '../../chain/test/helpers/several-wallets-chain.js';
import { mockChainStubACKProvider } from '../../publisher/test/_helpers/acks.js';
import { mockSealCtx, wrapPublisherForTest } from '../../publisher/test/_helpers/seal.js';

const KAV10 = `0x${'aa'.repeat(20)}`;

afterEach(() => { vi.restoreAllMocks(); });

async function publishDirectly(configured: boolean) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const node = severalWalletsChain([PUBLISH_COST / 2n, PLENTY]);
  node.allowAll();
  node.adapter.getEvmChainId = async () => 100n;
  node.adapter.getKnowledgeAssetsLifecycleAddress = async () => KAV10;
  const agent = await DKGAgent.create({
    name: 'SeveralWallets', listenHost: '127.0.0.1', listenPort: 0, chainAdapter: node.adapter,
    ...(configured ? { publisherAddress: node.wallets[0]!.address } : {}),
  });
  try {
    node.adapter.signerIndex = 0;
    const publisher = wrapPublisherForTest(agent.publisher, {
      author: ethers.Wallet.createRandom(),
      ctx: mockSealCtx({ chainId: 100n, kav10Address: KAV10 }),
      v10ACKProvider: mockChainStubACKProvider(),
    });
    publisher.setIdentityId(5n);
    const phases: string[] = [];
    const result = await publisher.publish({
      contextGraphId: '42',
      quads: [{
        subject: 'urn:test:several-wallets', predicate: 'http://schema.org/name', object: '"Several wallets"',
        graph: 'did:dkg:context-graph:42',
      }],
      onPhase: (phase, status) => { if (status === 'start') phases.push(phase); },
    }).then((value) => ({ value }), (error: unknown) => ({ error }));
    return { node, result, signed: phases.filter((phase) => phase.startsWith('chain:txsigned:')) };
  } finally {
    await agent.stop().catch(() => {});
  }
}

describe('a direct publish when the wallet the node chose cannot pay the gas', () => {
  it('is sent once, by the wallet that can', async () => {
    const { node, result, signed } = await publishDirectly(false);
    expect(result).toMatchObject({ value: { status: 'confirmed', onChainResult: { publisherAddress: node.wallets[1]!.address } } });
    expect(node.sent()).toEqual(['1 publish 7']);
    expect(signed).toEqual([`chain:txsigned:tx-${node.chain.sent[0]!.hash}`]);
  });

  it('stays with the wallet that is configured', async () => {
    const { node, result, signed } = await publishDirectly(true);
    expect(result).not.toMatchObject({ value: { status: 'confirmed' } });
    expect(node.sent()).toEqual([]);
    expect(signed).toHaveLength(1);
  });
});
