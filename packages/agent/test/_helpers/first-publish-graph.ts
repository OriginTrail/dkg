import { expect, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import type { DKGAgent } from '../../src/dkg-agent.js';
import { completeResult } from '../../../publisher/test/_helpers/journal-completion.js';
import { makeTestKaNumberAllocator } from './ka-allocator.js';

/** How a registration transaction ends. After `unknown` it may still be mined. */
export type RegistrationEnd = 'success' | 'no funds' | 'unknown';

export const PRIMARY_WALLET = `0x${'22'.repeat(20)}`;

function endWith(end: RegistrationEnd): void {
  if (end === 'unknown') throw new Error('Timed out waiting 600000ms for receipt of 0xabc');
  if (end === 'no funds') {
    throw Object.defineProperty(
      Object.assign(new Error('insufficient funds for gas * price + value'), { code: 'INSUFFICIENT_FUNDS' }),
      'refusedWalletAddress', { value: PRIMARY_WALLET, enumerable: false },
    );
  }
}

/**
 * A graph that is not registered yet, with sealed and shared assets, on a real agent. Two things
 * are replaced: the first registration transaction stays out until `end` is called, and a publish
 * transaction is only written down.
 */
export async function firstPublishGraph(
  Agent: Pick<typeof DKGAgent, 'create'>, label: string, assets: readonly string[],
  access: { accessPolicy: 0 | 1; allowedAgents?: string[] } = { accessPolicy: 0 },
) {
  const wallet = ethers.Wallet.createRandom();
  const chain = new MockChainAdapter('mock:31337', wallet.address);
  const owner = chain.signerAddress;
  const node = await Agent.create({ name: label, chainAdapter: chain, kaNumberAllocator: makeTestKaNumberAllocator() }) as any;
  node.node = { peerId: `12D3KooW${label}`, libp2p: { getPeers: () => [] } };
  node.gossip = { getSubscribers: () => [], subscribe: vi.fn(), onMessage: vi.fn(), publish: vi.fn(async () => undefined) };
  node.defaultAgentAddress = owner;

  const id = `${owner}/${label}`;
  await node.createContextGraph({ id, name: id, callerAgentAddress: owner, ...access });
  for (const name of assets) {
    await node.assertion.create(id, name);
    await node.assertion.write(id, name, [tripleOf(name)]);
    await node.assertion.finalize(id, name, {
      authorAgentAddress: owner,
      authorSignTypedData: async (data: any) => {
        const signature = ethers.Signature.from(await wallet.signTypedData(data.domain, data.types, data.message));
        return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
      },
    });
    await node.assertion.promote(id, name);
  }

  /** Every registration that was sent, by how it ended. Those after the first one end as `later` says. */
  const registrations: RegistrationEnd[] = [];
  const next = { later: 'success' as RegistrationEnd };
  const first = Promise.withResolvers<RegistrationEnd>();
  const register = chain.createOnChainContextGraph.bind(chain);
  let mine: () => Promise<unknown> = async () => {};
  chain.createOnChainContextGraph = async (params) => {
    const index = registrations.push(next.later) - 1;
    if (index === 0) registrations[0] = await first.promise;
    mine = () => register(params);
    endWith(registrations[index]!);
    return register(params);
  };

  /** Every publish that was sent, by the graph id it went to. */
  const published: string[] = [];
  const send = (target: string | undefined) => {
    // On a real chain the publisher refuses this before it sends anything.
    if (!target) throw Object.assign(new Error('Context graph is not registered on-chain.'), { code: 'CG_NOT_REGISTERED' });
    published.push(target);
    return completeResult();
  };
  node.publisher.publish = vi.fn(async (options: any) => send(options.onChainContextGraphId));
  node.publisher.publishFromSharedMemory = vi.fn(async (_graph: unknown, _selection: unknown, options: any) => send(options.onChainContextGraphId));

  const lookups = vi.spyOn(node, 'resolveCurrentNameHashContextGraphBinding');
  return {
    node, id, owner, registrations, next, published,
    transactionIsOut: () => vi.waitFor(() => expect(registrations).toHaveLength(1)),
    /** Until this many lookups of the graph's id met the running registration. */
    met: (count: number) => vi.waitFor(() => expect(
      lookups.mock.settledResults.filter(({ type }) => type === 'rejected').length,
    ).toBeGreaterThanOrEqual(count)),
    end: (how: RegistrationEnd) => first.resolve(how),
    /** The last registration, whose end was unknown, is mined after all. */
    mine: () => mine(),
  };
}

export function tripleOf(name: string) {
  return { subject: `urn:asset:${name}`, predicate: 'http://schema.org/name', object: `"${name}"`, graph: '' };
}
