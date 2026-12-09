// SPDX-License-Identifier: Apache-2.0
/**
 * The marketplace's status against MockChainAdapter: the running epoch and its
 * length, the node's identity, the chain as its config names it or as the
 * chain says when the config names none, and what the daemon passes in.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { HubContractNotFoundError, MockChainAdapter, marketplaceChainOf } from '@origintrail-official/dkg-chain';
import { NO_FX, chainNameOf, statusView, type StatusFacts } from '../src/index.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);

const facts = (extra: Partial<StatusFacts> = {}): StatusFacts => ({
  buying: true,
  selling: false,
  role: 'edge',
  chain: { chainId: 84532, name: 'Base Sepolia' },
  buyerWallet: SIGNER.address,
  graph: { id: 'testnet-marketplace', admitted: true },
  fx: { ...NO_FX },
  ...extra,
});

describe('chainNameOf', () => {
  it("names the chain a config's chain id names, and nothing else", () => {
    expect(chainNameOf('base:84532')).toEqual({ chainId: 84532, name: 'Base Sepolia' });
    expect(chainNameOf(' 8453 ')).toEqual({ chainId: 8453, name: 'Base' });
    expect(chainNameOf('gnosis:100')).toEqual({ chainId: 100, name: 'Gnosis' });
    expect(chainNameOf('neuroweb:2043')).toEqual({ chainId: 2043, name: 'NeuroWeb' });
    expect(chainNameOf('evm:31337')).toEqual({ chainId: 31337, name: 'Hardhat' });
    // An id the node has no name for: the id's prefix, else the number.
    expect(chainNameOf('devnet:9999')).toEqual({ chainId: 9999, name: 'devnet' });
    expect(chainNameOf('9999')).toEqual({ chainId: 9999, name: 'chain 9999' });
    for (const none of [undefined, '', 'base', 'base:', 'base:12a', ':84532']) expect(chainNameOf(none)).toBeNull();
  });
});

describe('statusView', () => {
  it('reads the running epoch and the identity from the chain, and takes the rest as given', async () => {
    const mock = new MockChainAdapter('mock:31337', SIGNER.address);
    const identityId = await mock.ensureProfile();
    const chain = marketplaceChainOf(mock)!;
    const times = await chain.getEpochTimes();
    const status = await statusView(chain, facts());
    expect(status).toEqual({
      buying: true,
      selling: false,
      role: 'edge',
      epoch: times.epoch,
      startsAt: times.startsAt,
      endsAt: times.endsAt,
      epochSeconds: times.endsAt - times.startsAt,
      chain: { chainId: 84532, name: 'Base Sepolia' },
      buyerWallet: SIGNER.address,
      identityId: Number(identityId),
      graph: { id: 'testnet-marketplace', admitted: true },
      fx: NO_FX,
    });
    expect(status.identityId).toBeGreaterThan(0);
  });

  it('answers no identity for a node without one, and names the chain from its contracts only when the config names none', async () => {
    const chain = marketplaceChainOf(new MockChainAdapter('mock:31337', SIGNER.address))!;
    const contracts = vi.spyOn(chain, 'getMarketplaceContracts');
    expect((await statusView(chain, facts())).identityId).toBeNull();
    // The contracts are looked up all the same, and the config's name kept.
    expect(contracts).toHaveBeenCalledTimes(1);
    contracts.mockResolvedValueOnce({ ...(await chain.getMarketplaceContracts()), chainId: 777 });
    expect((await statusView(chain, facts())).chain).toEqual({ chainId: 84532, name: 'Base Sepolia' });
    const named = await statusView(chain, facts({ chain: null, buying: false, buyerWallet: null, graph: null }));
    expect(named).toMatchObject({ chain: { chainId: 31337, name: 'Hardhat' }, buying: false, buyerWallet: null, graph: null });
    contracts.mockResolvedValueOnce({ ...(await chain.getMarketplaceContracts()), chainId: 777 });
    expect((await statusView(chain, facts({ chain: null }))).chain).toEqual({ chainId: 777, name: 'chain 777' });
  });

  it('is refused for a chain without the marketplace contracts, whether or not the config names the chain', async () => {
    const chain = marketplaceChainOf(new MockChainAdapter('mock:31337', SIGNER.address))!;
    const missing = new HubContractNotFoundError('ServiceSubscriptions', '0x0000000000000000000000000000000000000001');
    vi.spyOn(chain, 'getMarketplaceContracts').mockRejectedValue(missing);
    // The epoch and the identity read as they would.
    await expect(statusView(chain, facts())).rejects.toBe(missing);
    await expect(statusView(chain, facts({ chain: null }))).rejects.toBe(missing);
  });
});
