/**
 * `createChallenge` on RPC endpoints that have not seen its block yet: they
 * still return the node's previous challenge. The receipt's event says which
 * challenge was created.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface, ethers } from 'ethers';
import { RpcEndpointBehindError } from '../src/created-challenge-read.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { _resetRpcFailoverStatsForTest } from '../src/rpc-failover-log.js';

const IDENTITY_ID = 7n;
const CONTEXT_GRAPH_ID = 3n;
const rsInterface = new Interface([
  'event ChallengeGenerated(uint72 indexed identityId,uint256 indexed contextGraphId,uint256 indexed knowledgeAssetId,uint256 chunkId,uint256 epoch,uint256 activeProofPeriodStartBlock)',
]);

const CREATED = {
  knowledgeAssetId: 11n, knowledgeAssetStorageContract: ethers.ZeroAddress, chunkId: 2n, epoch: 5n,
  activeProofPeriodStartBlock: 1050n, proofingPeriodDurationInBlocks: 50n, solved: false, isCurated: false,
  challengeLeafCount: 4n, challengeRoot: `0x${'22'.repeat(32)}`,
};
type RawChallenge = typeof CREATED;
/** The challenge of the period before, for the same asset. */
const PREVIOUS: RawChallenge = { ...CREATED, chunkId: 1n, activeProofPeriodStartBlock: 1000n, solved: true };
const EMPTY: RawChallenge = {
  ...CREATED, knowledgeAssetId: 0n, chunkId: 0n, epoch: 0n, activeProofPeriodStartBlock: 0n, challengeRoot: ethers.ZeroHash,
};

/** An adapter whose transaction is mined at once. Each endpoint answers the challenge read with its own function. */
function adapterOver(...endpoints: Array<() => RawChallenge>) {
  const adapter: any = new EVMChainAdapter({
    rpcUrls: endpoints.map((_, index) => `http://127.0.0.1:${59_000 + index}`),
    privateKey: `0x${'11'.repeat(32)}`,
    adminPrivateKey: `0x${'22'.repeat(32)}`,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337',
    staticNetwork: false,
  });
  const reads = endpoints.map((answer) => vi.fn(async (_identityId: bigint) => answer()));
  adapter.providers = reads.map((read) => ({ getNetwork: async () => ({ chainId: 31337n }), read }));
  const { topics, data } = rsInterface.encodeEventLog('ChallengeGenerated', [
    IDENTITY_ID, CONTEXT_GRAPH_ID, CREATED.knowledgeAssetId, CREATED.chunkId, CREATED.epoch, CREATED.activeProofPeriodStartBlock,
  ]);
  const send = vi.fn(async () => ({
    hash: `0x${'33'.repeat(32)}`, blockNumber: 1051, index: 0, status: 1, logs: [{ topics, data }],
  }));
  adapter.init = async () => undefined;
  adapter.getRandomSampling = async () => ({
    rs: { interface: rsInterface },
    rss: { connect: (provider: { read: unknown }) => ({ getNodeChallenge: provider.read }) },
  });
  adapter.sendRandomSamplingTx = send;
  return { adapter, reads, send };
}

/** An endpoint that shows the created challenge from its `n`th answer on. */
function behindUntil(n: number, before: RawChallenge = PREVIOUS): () => RawChallenge {
  let answers = 0;
  return () => { answers += 1; return answers >= n ? CREATED : before; };
}

describe('createChallenge read-back', () => {
  beforeEach(() => {
    _resetRpcFailoverStatsForTest();
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => { vi.useRealTimers(); });

  async function settle(work: Promise<unknown>) {
    const result = work.then((value) => ({ value }), (error: Error) => ({ error }));
    await vi.runAllTimersAsync();
    return result as Promise<{ value?: any; error?: Error }>;
  }

  it('reads once when the endpoint already has the new challenge', async () => {
    const { adapter, reads } = adapterOver(() => CREATED, () => CREATED);
    const { value } = await settle(adapter.createChallenge());
    expect(value).toMatchObject({
      contextGraphId: CONTEXT_GRAPH_ID,
      challenge: { knowledgeAssetId: 11n, chunkId: 2n, epoch: 5n, activeProofPeriodStartBlock: 1050n, solved: false },
    });
    expect(reads.map((read) => read.mock.calls)).toEqual([[[IDENTITY_ID]], []]);
  });

  it('asks the next endpoint at once when the first still returns the previous challenge', async () => {
    const { adapter, reads } = adapterOver(() => PREVIOUS, () => CREATED);
    const { value } = await settle(adapter.createChallenge());
    expect(value.challenge.activeProofPeriodStartBlock).toBe(1050n);
    expect(reads.map((read) => read.mock.calls.length)).toEqual([1, 1]);
  });

  it.each<[string, RawChallenge]>([
    ['is empty', EMPTY],
    ['is still unsolved', { ...PREVIOUS, solved: false }],
    ['has another asset', { ...CREATED, knowledgeAssetId: 12n }],
    ['has another chunk', { ...CREATED, chunkId: 3n }],
    ['has another epoch', { ...CREATED, epoch: 4n }],
    ['has another period', { ...CREATED, activeProofPeriodStartBlock: 1000n }],
  ])('reads again when the answer %s', async (_, before) => {
    const { adapter, reads, send } = adapterOver(behindUntil(3, before));
    const { value } = await settle(adapter.createChallenge());
    expect(value.challenge).toMatchObject({ knowledgeAssetId: 11n, chunkId: 2n, epoch: 5n, activeProofPeriodStartBlock: 1050n });
    expect(reads[0]).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledOnce();
  });

  it('keeps reading an endpoint that is behind while the other one fails', async () => {
    const { adapter, reads } = adapterOver(behindUntil(2), () => {
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    });
    const { value } = await settle(adapter.createChallenge());
    expect(value.challenge.activeProofPeriodStartBlock).toBe(1050n);
    expect(reads[1]).toHaveBeenCalledOnce();
  });

  it('gives up after a few seconds, names the reason and sends no second transaction', async () => {
    const { adapter, reads, send } = adapterOver(() => PREVIOUS);
    const { error } = await settle(adapter.createChallenge());
    expect(error).toBeInstanceOf(RpcEndpointBehindError);
    expect(error?.message).toMatch(/block 1051.*RPC endpoint is behind/s);
    expect(Date.now()).toBeGreaterThan(2_000);
    expect(Date.now()).toBeLessThanOrEqual(5_000);
    expect(reads[0].mock.calls.length).toBeLessThanOrEqual(6);
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not repeat a read that no endpoint answered', async () => {
    const down = () => { throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }); };
    const { adapter, reads } = adapterOver(down, down);
    const { error } = await settle(adapter.createChallenge());
    expect(error).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    expect(reads.map((read) => read.mock.calls.length)).toEqual([1, 1]);
  });
});
