/**
 * B8 — `decodeConvictionCostCovered` unit coverage (no chain needed).
 *
 * The CostCovered event is emitted by the PublishingConviction LOGIC contract
 * (a different address than KA storage), so `createKnowledgeAssets` decodes it
 * in a separate pass via the PCA logic ABI. A real PCA-covered publish needs a
 * StorageACK quorum (multi-node), so the end-to-end 3-route surfacing is
 * exercised on the CI devnet @mutating lane; here we pin the decode itself by
 * round-tripping a synthesized log through the same interface.
 */
import { describe, it, expect } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { attributionEvidence, publishAttribution } from '../src/publish-attribution.js';
import { Interface, type JsonRpcProvider, type TransactionRequest } from 'ethers';
import { decodeConvictionCostCovered } from '../src/evm-adapter-base.js';
import { PublishMethods } from '../src/evm-adapter-publish.js';
import { getPcaLogicInterface } from '../src/evm-adapter-errors.js';

function costCoveredLog(values: bigint[]): { topics: string[]; data: string } {
  const iface = getPcaLogicInterface();
  const ev = iface.getEvent('CostCovered');
  if (!ev) throw new Error('CostCovered event missing from PublishingConviction ABI');
  const { topics, data } = iface.encodeEventLog(ev, values);
  return { topics, data };
}

const KAS = '0x1111111111111111111111111111111111111111';

function kaCreatedLog(): { address: string; topics: string[]; data: string } {
  const iface = new Interface([
    'event KnowledgeAssetCreated(uint256 id, address author)',
  ]);
  const ev = iface.getEvent('KnowledgeAssetCreated');
  if (!ev) throw new Error('KnowledgeAssetCreated event missing from test ABI');
  const { topics, data } = iface.encodeEventLog(ev, [55n, '0x2222222222222222222222222222222222222222']);
  return { address: KAS, topics, data };
}

describe('decodeConvictionCostCovered (B8)', () => {
  it('round-trips a CostCovered log into bigint discount detail', () => {
    // accountId, epoch, baseCost, discountedCost, drawnFromEpoch, drawnFromTopUp
    const log = costCoveredLog([7n, 42n, 1000n, 700n, 500n, 200n]);
    expect(decodeConvictionCostCovered([log])).toEqual({
      accountId: 7n,
      epoch: 42,
      baseCost: 1000n,
      discountedCost: 700n,
      drawnFromEpoch: 500n,
      drawnFromTopUp: 200n,
    });
  });

  it('returns undefined when there is no CostCovered log', () => {
    expect(decodeConvictionCostCovered([])).toBeUndefined();
    // An unrelated/garbage log is ignored, not thrown.
    expect(decodeConvictionCostCovered([{ topics: ['0x' + '11'.repeat(32)], data: '0x' }])).toBeUndefined();
  });

  it('finds CostCovered among unrelated logs', () => {
    const out = decodeConvictionCostCovered([
      { topics: ['0x' + 'aa'.repeat(32)], data: '0x' },
      costCoveredLog([1n, 2n, 3n, 4n, 5n, 6n]),
    ]);
    expect(out?.accountId).toBe(1n);
    expect(out?.discountedCost).toBe(4n);
  });

  it('attaches CostCovered when resolving a V10 publish receipt by tx hash', async () => {
    const parser = Object.create(PublishMethods.prototype) as PublishMethods & {
      contracts: Record<string, unknown>;
      getBlockTimestamp: () => Promise<number>;
      getFinalizedBlockTimestamp: () => Promise<number>;
    };
    parser.contracts = {
      knowledgeAssetStorage: {
        target: KAS,
        interface: new Interface([
          'event KnowledgeAssetCreated(uint256 id, address author)',
        ]),
      },
    };
    parser.getBlockTimestamp = async () => 1234;
    parser.getFinalizedBlockTimestamp = async () => 1234;

    const out = await parser.parseV10PublishReceipt({
      hash: '0xabc',
      blockNumber: 12,
      index: 3,
      from: '0x3333333333333333333333333333333333333333',
      logs: [
        kaCreatedLog(),
        costCoveredLog([7n, 42n, 1000n, 700n, 500n, 200n]),
      ],
    } as any);

    expect(out?.kaId).toBe(55n);
    expect(out?.convictionCostCovered).toEqual({
      accountId: 7n,
      epoch: 42,
      baseCost: 1000n,
      discountedCost: 700n,
      drawnFromEpoch: 500n,
      drawnFromTopUp: 200n,
    });
  });
});

describe('confirmed PCA publish attribution', () => {
  const cost = { accountId: 77n, epoch: 9 };
  const account = { primary: 22n, createdEpoch: 3, changedEpoch: 4 };
  const signer = '0x0000000000000000000000000000000000000001';

  it('pins both Hub bindings and account reads to the confirmed block, rejecting a different fork', async () => {
    const identity = '0x2222222222222222222222222222222222222222';
    const nft = '0x3333333333333333333333333333333333333333';
    const hub = new Interface(loadAbi('Hub'));
    const ids = new Interface(loadAbi('IdentityStorage'));
    const accounts = new Interface(loadAbi('DKGPublishingConvictionNFT'));
    const provider = {
      getBlock: async (height: number) => ({ hash: height === 42 ? 'canonical' : 'other' }),
      call: async (tx: TransactionRequest) => {
        expect(tx.blockTag).toBe(42);
        if (tx.to === KAS) {
          const [name] = hub.decodeFunctionData('getContractAddress', tx.data!);
          return hub.encodeFunctionResult('getContractAddress', [
            name === 'IdentityStorage' ? identity : name === 'DKGPublishingConvictionNFT' ? nft : KAS,
          ]);
        }
        if (tx.to === identity) {
          expect(ids.decodeFunctionData('getIdentityId', tx.data!)[0]).toBe(signer);
          return ids.encodeFunctionResult('getIdentityId', [11n]);
        }
        expect(tx.to).toBe(nft);
        expect(accounts.decodeFunctionData('accounts', tx.data!)[0]).toBe(cost.accountId);
        return accounts.encodeFunctionResult('accounts', [90, 3, 17, 4, 19, 14, 100, 1, false, 22, 4]);
      },
    } as unknown as JsonRpcProvider;
    const lookup = (blockHash: string) => attributionEvidence(provider, KAS, { blockHash, blockNumber: 42 }, signer, cost.accountId);
    expect(await lookup('canonical')).toEqual({ signerIdentity: 11n, account });
    await expect(lookup('other')).rejects.toThrow('Publish block changed');
  });

  it('distinguishes the paying wallet, signer identity, claim and PCA allocation', () => {
    const facts = publishAttribution(signer, 11n, cost, { signerIdentity: 11n, account });
    expect(facts).toEqual({
      signerWallet: signer, signerNodeIdentityId: '11', publisherNodeIdentityId: '11', pcaAccountId: '77',
      pcaPrimaryNode: '22', allocationNode: '22', allocationStatus: 'designated', publisherDiffersFromPrimary: true,
    });
    expect(publishAttribution(signer, 22n, cost, { signerIdentity: 11n, account }).publisherDiffersFromPrimary).toBe(false);
  });

  it('distinguishes an unavailable read, zero designation and a future-only change', () => {
    expect(publishAttribution(signer, 1n, cost, null)).toMatchObject({
      allocationNode: null, allocationStatus: 'unknown', publisherDiffersFromPrimary: null,
    });
    for (const [primary, changedEpoch, createdEpoch, status, allocation] of [
      [0n, 3, 3, 'undesignated', null], [22n, 9, 3, 'changed-this-epoch', null], [22n, 9, 9, 'designated', '22'],
    ] as const) {
      expect(publishAttribution(signer, 11n, cost, { signerIdentity: 11n, account: { primary, changedEpoch, createdEpoch } }))
        .toMatchObject({ allocationStatus: status, allocationNode: allocation });
    }
  });
});
