// SPDX-License-Identifier: Apache-2.0

/**
 * What the chain adapter tells about a registration that is sent: the transaction, before the send,
 * and later whether it can still be mined.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { classifyContextGraphRegistrationFailure } from '../src/context-graph-registration-error.js';
import { isContextGraphNameHashOvertaken } from '../src/context-graph-name-hash-resolver.js';
import { runBeforeBroadcast, type SentContextGraphRegistration } from '../src/context-graph-registration-transaction.js';
import { fixture, historicalFixture, minimalConfig, NAME_HASH, OTHER_HASH } from './context-graph-name-hash-reverse-resolution.fixtures.js';
import { fakeClock, settled, simulatedWalletChain } from './helpers/simulated-wallet-chain.js';

const WALLET = `0x${'11'.repeat(20)}`;
const NONCE = 12;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the transaction of a registration, before it is sent', () => {
  const PARAMS = { accessPolicy: 1, publishPolicy: 0 } as const;

  it('is given with its wallet, nonce and hash, and the approval of the deposit is not', async () => {
    fakeClock();
    const { adapter, chain, sent } = simulatedWalletChain();
    const signed: SentContextGraphRegistration[] = [];
    const beforeBroadcast = async (registration: SentContextGraphRegistration) => {
      expect(chain.sent.map(({ hash }) => hash)).not.toContain(registration.txHash);
      signed.push(registration);
    };

    expect((await settled(adapter.createOnChainContextGraph({ ...PARAMS, beforeBroadcast }))).error).toBeUndefined();

    expect(sent()).toEqual(['12 approve', '13 createContextGraph']);
    expect(signed).toEqual([{ txHash: chain.sent[1]!.hash, from: adapter.signer.address, nonce: 13 }]);
  });

  it('is not sent when it could not be kept, and counts as not sent', async () => {
    fakeClock();
    const { adapter, sent } = simulatedWalletChain();
    const storeIsDown = new Error('the store is down');

    const { error } = await settled(adapter.createOnChainContextGraph({
      ...PARAMS, beforeBroadcast: async () => { throw storeIsDown; },
    }));

    expect(error).toBe(storeIsDown);
    expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
    expect(sent()).toEqual(['12 approve']);
  });

  it('is not given when its nonce is not known', async () => {
    const hook = vi.fn(async () => undefined);
    await runBeforeBroadcast(hook, { txHash: '0x1', from: WALLET });
    expect(hook).not.toHaveBeenCalled();
  });
});

interface Endpoint {
  /** The wallet's count and the newest graph at the finalized block. */
  count?: number;
  newest?: bigint;
  /** The same at the latest block, which can still be replaced. */
  latestCount?: number;
  chainId?: bigint;
  finalized?: 'missing' | 'refused';
}

/** An adapter with these endpoints. */
function endpoints(...list: Endpoint[]): any {
  const adapter: any = new EVMChainAdapter({ ...minimalConfig(), chainId: 'gnosis:100' });
  adapter.init = async () => {};
  adapter.providers = list.map(({ count = 0, newest = 0n, latestCount = 99, chainId = 100n, finalized }) => ({
    getNetwork: async () => ({ chainId }),
    getBlock: async (tag: string) => {
      if (tag !== 'finalized') return { number: 200 };
      if (finalized === 'refused') throw new Error('unknown block tag');
      return finalized === 'missing' ? null : { number: 150 };
    },
    getTransactionCount: async (address: string, block: number) => {
      expect(address).toBe(WALLET);
      return block === 150 ? count : latestCount;
    },
    newestAt: async (block: number) => (block === 150 ? newest : 999n),
  }));
  adapter.validatedRpcEndpoint = (provider: unknown) => ({ providerForRequest: async () => provider });
  adapter.contracts = { contextGraphStorage: {} };
  adapter.rebindContract = (_storage: unknown, provider: any) => ({
    getLatestContextGraphId: ({ blockTag }: { blockTag: number }) => provider.newestAt(blockTag),
  });
  return adapter;
}

describe('whether a sent registration can still be mined', () => {
  const read = (...list: Endpoint[]) => endpoints(...list).readFinalizedRegistryPastNonce({ from: WALLET, nonce: NONCE });

  it.each<[string, Endpoint[], bigint | null]>([
    ['its nonce is used in a finalized block', [{ count: 13, newest: 40n }], 40n],
    ['its nonce is the next one', [{ count: 12, newest: 40n }], null],
    ['the wallet is before its nonce', [{ count: 3, newest: 40n }], null],
    ['the endpoint has no finalized block', [{ count: 13, finalized: 'missing' }], null],
    ['the endpoint does not know the word', [{ count: 13, finalized: 'refused' }], null],
    ['the endpoint is on another chain', [{ count: 13, chainId: 8453n }], null],
    ['one of two endpoints is behind', [{ count: 13, newest: 40n }, { count: 12, newest: 39n }], null],
    ['two of three endpoints are behind', [{ count: 12 }, { count: 13, newest: 40n }, { count: 12 }], null],
    ['one of three endpoints is behind', [{ count: 13, newest: 40n }, { count: 12 }, { count: 14, newest: 41n }], 41n],
    ['one of three endpoints is down', [{ finalized: 'refused' }, { count: 13, newest: 41n }, { count: 14, newest: 40n }], 41n],
  ])('%s', async (_case, list, newest) => {
    expect(await read(...list)).toEqual(newest === null ? null : { newestContextGraphId: newest });
  });

  it('ends with its caller', async () => {
    const gone = new Error('the caller is gone');
    await expect(endpoints({ count: 13 }).readFinalizedRegistryPastNonce({ from: WALLET, nonce: NONCE }, { signal: AbortSignal.abort(gone) }))
      .rejects.toBe(gone);
  });
});

describe('a name lookup that has to know a certain graph', () => {
  it('answers once the endpoints know it, and has no answer before', async () => {
    const { adapter, hashes, setLatestId } = fixture([OTHER_HASH]);
    const lookUp = (newestContextGraphId: bigint) => adapter.resolveContextGraphIdsByNameHashes([NAME_HASH], { newestContextGraphId });
    expect((await lookUp(1n)).get(NAME_HASH)).toBeNull();

    const behind = await lookUp(2n).catch((error: unknown) => error);
    expect(isContextGraphNameHashOvertaken(behind)).toBe(true);
    expect((behind as Error).message).toMatch(/has 2 Context Graphs, but the RPC endpoints know only 1/);

    hashes.set(2n, NAME_HASH);
    setLatestId(2n);
    expect((await lookUp(2n)).get(NAME_HASH)).toBe(2n);
  });

  it('holds the scan of the creation events to it, too', async () => {
    const { adapter, setLatestId } = historicalFixture([[]], 65n);
    const lookUp = (newestContextGraphId: bigint) => adapter.resolveContextGraphIdsByNameHashes([ethers.id('free')], { newestContextGraphId });
    expect((await lookUp(65n)).get(ethers.id('free'))).toBeNull();

    // The scan reads its own counter, 65, at the head it pinned.
    setLatestId(66n);
    await expect(lookUp(66n)).rejects.toThrow(/has 66 Context Graphs, but the RPC endpoints know only 65/);
  });
});
