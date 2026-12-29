// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Contract, getAddress, Interface, JsonRpcProvider, type TransactionRequest } from 'ethers';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { createMulticall3, MULTICALL3_ADDRESS } from '../src/evm-multicall-wire.js';
import { attributionEvidence } from '../src/publish-attribution.js';
import { pcaReader } from './pca-attribution-reader.js';

const HUB = '0x0000000000000000000000000000000000000001';
const IDENTITY = '0x2222222222222222222222222222222222222222';
const NFT = '0x3333333333333333333333333333333333333333';
const MOVED = '0x4444444444444444444444444444444444444444';
const WALLET = '0x5555555555555555555555555555555555555555';
const RECEIPT = { blockNumber: 123, blockHash: `0x${'cd'.repeat(32)}` };
const EVIDENCE = { signerIdentity: 11n, account: { primary: 22n, createdEpoch: 3, changedEpoch: 4 } };
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADMIN_PK = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';

const wire = createMulticall3().interface as Interface;

/** What a contract the Hub no longer names still answers. */
function oldAnswer(data: string): string {
  const ids = new Interface(loadAbi('IdentityStorage'));
  return data.startsWith(ids.getFunction('getIdentityId')!.selector)
    ? ids.encodeFunctionResult('getIdentityId', [99n])
    : new Interface(loadAbi('DKGPublishingConvictionNFT')).encodeFunctionResult('accounts', [90, 1, 70, 4, 19, 67, 100, 1, false, 99, 1]);
}

/** An endpoint which answers single reads and, through the same reads, Multicall3. */
function endpoint(options: {
  blockHash?: string | null; failInner?: number; refuseAggregate?: boolean; refuseReads?: boolean; code?: string;
} = {}) {
  const reader = pcaReader(HUB, RECEIPT.blockNumber, 7n);
  const requests: string[] = [];
  const single = (tx: TransactionRequest) => {
    if (options.refuseReads) return Promise.reject(new Error('header not found'));
    if (tx.to === MOVED) return Promise.resolve(oldAnswer(tx.data!));
    return reader.call(tx);
  };
  const provider = new JsonRpcProvider('http://127.0.0.1:59998', 31337, { staticNetwork: true });
  Object.assign(provider, {
    call: async (tx: TransactionRequest) => {
      if (tx.to !== getAddress(MULTICALL3_ADDRESS)) { requests.push('call'); return single(tx); }
      requests.push('aggregate');
      if (options.refuseAggregate) throw new Error('header not found');
      expect(tx.blockTag).toBe(RECEIPT.blockNumber);
      const [calls] = wire.decodeFunctionData('aggregate3', tx.data!);
      const answers = await Promise.all([...calls].map(async ({ target, callData }: any, index: number) => (
        index === options.failInner ? [false, '0x'] : [true, await single({ to: target, data: callData, blockTag: tx.blockTag })]
      )));
      return wire.encodeFunctionResult('aggregate3', [answers]);
    },
    getBlock: async (height: number) => {
      requests.push('block');
      expect(height).toBe(RECEIPT.blockNumber);
      return options.blockHash === null ? null : { hash: options.blockHash ?? RECEIPT.blockHash };
    },
    getCode: async () => { requests.push('code'); return options.code ?? '0x'; },
  });
  return { provider, requests, lookups: reader.lookups };
}

const shortcut = (addresses: { identityStorage?: string; convictionNft?: string } = {}) => ({
  multicall3: createMulticall3(), identityStorage: IDENTITY, convictionNft: NFT, ...addresses,
});
const read = (provider: JsonRpcProvider, known?: ReturnType<typeof shortcut>) =>
  attributionEvidence(provider, HUB, RECEIPT, WALLET, 7n, known);

describe('attributionEvidence', () => {
  it('reads everything with two requests which leave together', async () => {
    const at = endpoint();
    expect(await read(at.provider, shortcut())).toEqual(EVIDENCE);
    expect(at.requests.sort()).toEqual(['aggregate', 'block']);
    expect(at.lookups).toEqual([WALLET]);
  });

  it('gives the same answer one read at a time, with the block read beside them', async () => {
    const at = endpoint();
    const answer = read(at.provider);
    expect(at.requests).toContain('block');
    expect(await answer).toEqual(EVIDENCE);
    expect(at.requests.sort()).toEqual(['block', 'call', 'call', 'call', 'call']);
  });

  it.each([
    ['the identity contract moved', shortcut({ identityStorage: MOVED }), {}],
    ['the account contract moved', shortcut({ convictionNft: MOVED }), {}],
    ['one of the reads failed', shortcut(), { failInner: 3 }],
    ['the endpoint refuses the request', shortcut(), { refuseAggregate: true }],
  ])('asks the Hub first when %s', async (_name, known, options) => {
    const at = endpoint(options);
    expect(await read(at.provider, known)).toEqual(EVIDENCE);
    expect(at.requests.filter((request) => request === 'call')).toHaveLength(4);
  });

  it.each([[undefined], [shortcut()]])('knows nothing of a replaced block', async (known) => {
    const at = endpoint({ blockHash: `0x${'99'.repeat(32)}` });
    await expect(read(at.provider, known)).rejects.toThrow('Publish block changed');
  });

  it.each([[undefined], [shortcut()]])('has no answer from an endpoint which is behind', async (known) => {
    expect(await read(endpoint({ blockHash: null, refuseReads: true }).provider, known)).toBeNull();
  });

  it('leaves unread facts unknown', async () => {
    expect(await read(endpoint({ refuseReads: true, refuseAggregate: true }).provider, shortcut()))
      .toEqual({ signerIdentity: null, account: null });
  });
});

describe('readPublishAttribution', () => {
  const result: any = {
    blockNumber: RECEIPT.blockNumber,
    convictionCostCovered: { accountId: 7n, epoch: 42 },
    attributionInput: { signerWallet: WALLET, publisherNodeIdentityId: 33n, blockHash: RECEIPT.blockHash },
  };
  const KNOWN = {
    signerNodeIdentityId: '11', pcaPrimaryNode: '22', allocationNode: '22', allocationStatus: 'designated',
    publisherDiffersFromPrimary: true, publisherNodeIdentityId: '33',
  };

  function adapterOver(...endpoints: ReturnType<typeof endpoint>[]) {
    const adapter: any = new EVMChainAdapter({
      rpcUrl: 'http://127.0.0.1:59998', privateKey: PK, adminPrivateKey: ADMIN_PK,
      hubAddress: HUB, chainId: 'evm:31337', staticNetwork: false,
    });
    adapter.providers = endpoints.map(({ provider }) => provider);
    adapter.rpcUrls = endpoints.map((_, index) => `https://endpoint-${index}.example`);
    adapter.contracts.identityStorage = new Contract(IDENTITY, loadAbi('IdentityStorage'));
    adapter.contracts.dkgPublishingConvictionNFT = new Contract(NFT, loadAbi('DKGPublishingConvictionNFT'));
    return adapter;
  }

  it('uses one request for the values once it knows that Multicall3 is there', async () => {
    const at = endpoint();
    const adapter = adapterOver(at);
    let present = false;
    adapter.backgroundReadBatching.knownMulticall3 = () => (present ? createMulticall3() : undefined);
    expect(await adapter.readPublishAttribution(result)).toMatchObject(KNOWN);
    expect(at.requests.sort()).toEqual(['block', 'call', 'call', 'call', 'call']);
    present = true;
    at.requests.length = 0;
    expect(await adapter.readPublishAttribution(result)).toMatchObject(KNOWN);
    expect(at.requests.sort()).toEqual(['aggregate', 'block']);
  });

  it('does not wait for the look at Multicall3, and does not use other code at its address', async () => {
    const at = endpoint({ code: '0x1234' });
    const adapter = adapterOver(at);
    for (let publish = 0; publish < 2; publish += 1) {
      expect(await adapter.readPublishAttribution(result)).toMatchObject(KNOWN);
    }
    expect(at.requests.filter((request) => request === 'code')).toHaveLength(1);
    expect(at.requests).not.toContain('aggregate');
  });

  it('asks the next endpoint when the first has not reached the block', async () => {
    const behind = endpoint({ blockHash: null, refuseReads: true });
    const current = endpoint();
    expect(await adapterOver(behind, current).readPublishAttribution(result)).toMatchObject(KNOWN);
    expect(behind.requests).toContain('block');
  });

  it('stays unknown when every endpoint is behind or the block was replaced', async () => {
    const behind = () => endpoint({ blockHash: null, refuseReads: true });
    for (const endpoints of [[behind(), behind()], [endpoint({ blockHash: `0x${'99'.repeat(32)}` }), endpoint()]]) {
      expect(await adapterOver(...endpoints).readPublishAttribution(result)).toMatchObject({
        signerNodeIdentityId: null, pcaPrimaryNode: null, allocationStatus: 'unknown',
      });
    }
  });
});
