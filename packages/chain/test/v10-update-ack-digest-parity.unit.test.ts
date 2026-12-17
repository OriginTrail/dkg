/**
 * V10 UPDATE StorageACK digest-parity (consensus-critical).
 *
 * Asserts that the off-chain `computeUpdateACKDigest` (the digest peers
 * sign + the ACK collector recovers against) produces EXACTLY the same
 * 32 bytes as the chain adapter's `computeV10UpdateAckDigest` for the
 * same inputs. If these ever drift, off-chain-collected signatures would
 * fail the on-chain `KnowledgeAssetsLifecycle._executeUpdateCore` verify
 * and updates would revert `MinSignaturesRequirementNotMet`.
 *
 * Also asserts `getUpdateAckDigestFields` resolves the on-chain fields
 * (contextGraphId / preUpdateMerkleRootCount / resolved newTokenAmount)
 * the publisher threads into BOTH the signed digest and the update tx.
 */
import { describe, it, expect, vi } from 'vitest';
import { ethers } from 'ethers';
import { EVMChainAdapter, type EVMAdapterConfig } from '../src/evm-adapter.js';
import { computeUpdateACKDigest } from '@origintrail-official/dkg-core';
import { connectable } from './connectable.js';

const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADMIN_PK = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const KAV10_ADDRESS = '0x000000000000000000000000000000000000c10a';
const TEST_CHAIN_ID = 31337n;

function minimalConfig(overrides: Partial<EVMAdapterConfig> = {}): EVMAdapterConfig {
  return {
    rpcUrl: 'http://127.0.0.1:59998',
    privateKey: DEPLOYER_PK,
    adminPrivateKey: ADMIN_PK,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337',
    ...overrides,
  };
}

/**
 * Build an adapter whose on-chain reads are stubbed to fixed values so
 * the digest computation is deterministic without a live chain.
 */
function makeStubbedAdapter(opts: {
  contextGraphId: bigint;
  preUpdateMerkleRootCount: bigint;
  currentTokenAmount: bigint;
  /** byteSize the adapter sees as "current" for growth-cost sizing. */
  currentByteSize: bigint;
}) {
  const a = new EVMChainAdapter(minimalConfig());
  (a as any).initialized = true;
  // R1/#1336: getEvmChainId reads chainId via readProvider (this.rpcFailover.read)
  // over this.providers[0] (=== this.provider in prod). Set the mock on BOTH so the
  // digest's chainId read resolves to the stub instead of dialling the placeholder RPC.
  const provider = {
    getNetwork: async () => ({ chainId: TEST_CHAIN_ID }),
    send: async (method: string) => {
      if (method === 'eth_chainId') return `0x${TEST_CHAIN_ID.toString(16)}`;
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
  (a as any).provider = provider;
  (a as any).providers = [provider];
  // The contract view reads go through readContract (this.rpcFailover.readContract)
  // → rebindContract (contract.connect(p)), so the contract stubs must be .connect-able.
  (a as any).contracts.knowledgeAssetsLifecycle = connectable({
    getAddress: async () => KAV10_ADDRESS,
  });
  (a as any).contracts.contextGraphStorage = connectable({
    kaToContextGraph: async () => opts.contextGraphId,
  });
  (a as any).contracts.knowledgeAssetStorage = connectable({
    getMerkleRoots: async () => new Array(Number(opts.preUpdateMerkleRootCount)).fill('0x00'),
    getTokenAmount: async () => opts.currentTokenAmount,
    // (preUpdateMerkleRootCount, minted, byteSize, endEpoch, tokenAmount, isImmutable, preUpdateMerkleLeafCount)
    getKnowledgeAssetUpdateContext: async () => [
      opts.preUpdateMerkleRootCount,
      0n,
      opts.currentByteSize,
      0n,
      opts.currentTokenAmount,
      false,
      0n,
    ],
  });
  return a;
}

describe('V10 UPDATE ACK digest parity (off-chain == adapter)', () => {
  const kaId = 123456789n;
  const contextGraphId = 7n;
  const preUpdateMerkleRootCount = 2n;
  const newMerkleRoot = ethers.getBytes(ethers.keccak256(ethers.toUtf8Bytes('new-root')));
  const newByteSize = 4096n;
  const currentTokenAmount = 1000n;
  const newMerkleLeafCount = 3;
  const mintAmount = 0n;
  const burnTokenIds: bigint[] = [];

  function inlineFixture() {
    const adapter = makeStubbedAdapter({
      contextGraphId, preUpdateMerkleRootCount, currentTokenAmount, currentByteSize: newByteSize,
    });
    const host = adapter as any;
    const sign = vi.fn(async (_message: Uint8Array) => { throw new Error('stop before dispatch'); });
    const readRoots = vi.fn(async () => ['first', 'second']);
    const readAmount = vi.fn(async () => currentTokenAmount);
    const readGraph = vi.fn(async () => contextGraphId);
    host.contracts.knowledgeAssetStorage = connectable({
      getLatestMerkleRootPublisher: async () => ethers.ZeroAddress,
      getMerkleRoots: readRoots, getTokenAmount: readAmount,
    });
    host.contracts.contextGraphStorage = connectable({ kaToContextGraph: readGraph });
    host.nextSigner = () => ({ signMessage: sign });
    const params = {
      kaId, newMerkleRoot, newByteSize, newMerkleLeafCount, mintAmount: 2, burnTokenIds: [5n],
      boundNewTokenAmount: 77n, publisherNodeIdentityId: 1n,
      newCatalogRoot: new Uint8Array(32).fill(42), newCatalogLeafCount: 4,
      authorAddress: ethers.ZeroAddress, authorR: new Uint8Array(32), authorVS: new Uint8Array(32),
    };
    return { adapter, host, params, sign, readRoots, readAmount, readGraph };
  }

  it('signs the already resolved transaction inputs without a second round of reads', async () => {
    const { adapter, params, sign, readRoots, readAmount, readGraph } = inlineFixture();
    readRoots.mockResolvedValueOnce(['first', 'second']).mockResolvedValue(['first', 'second', 'third']);
    await expect(adapter.updateKnowledgeCollectionV10(params)).rejects.toThrow('stop before dispatch');
    expect(sign).toHaveBeenCalledWith(computeUpdateACKDigest(
      TEST_CHAIN_ID, KAV10_ADDRESS, contextGraphId, kaId, preUpdateMerkleRootCount, newMerkleRoot,
      newByteSize, 77n, 2n, [5n], BigInt(newMerkleLeafCount), params.newCatalogRoot, 4n,
    ));
    for (const read of [readRoots, readAmount, readGraph]) expect(read).toHaveBeenCalledOnce();
  });

  it.each(['inline', 'digest', 'fields'])('refuses a Hub rotation during %s resolution', async mode => {
    const { adapter, host, params, sign, readRoots } = inlineFixture();
    readRoots.mockImplementationOnce(async () => {
      host.hubBindingGeneration++;
      host.contracts.knowledgeAssetsLifecycle = connectable({ getAddress: async () => ethers.ZeroAddress });
      return ['first', 'second'];
    });
    const args = { ...params, mintAmount: 2n };
    host.computeUpdateNewTokenAmount = async () => 77n;
    const result = mode === 'inline' ? adapter.updateKnowledgeCollectionV10(params)
      : mode === 'digest' ? adapter.computeV10UpdateAckDigest(args) : adapter.getUpdateAckDigestFields(args);
    await expect(result).rejects.toThrow('Hub bindings changed');
    expect(sign).not.toHaveBeenCalled();
  });

  it.each(['wallet wait', 'approval', 'preparation', 'unchanged'])(
    'checks the generation throughout the serialized update (%s)', async stage => {
      const { adapter, host, params } = inlineFixture();
      const prepared = { transaction: {}, signer: {} };
      const signed = { raw: 'stub' };
      host.ensureV10ApproveTrac = vi.fn(async () => {
        if (stage === 'approval') host.hubBindingGeneration++;
      });
      host.prepareV10WithAllowanceRecovery = vi.fn(async () => {
        if (stage === 'preparation') host.hubBindingGeneration++;
        return prepared;
      });
      host.signPreparedTransaction = vi.fn(async () => signed);
      host.dispatchSerializedV10Write = async (
        _signer: unknown, _method: unknown, _hook: unknown, build: (ctx: object) => Promise<unknown>,
      ) => {
        if (stage === 'wallet wait') host.hubBindingGeneration++;
        expect(await build({})).toBe(signed);
        return { status: 1, hash: 'stub', blockNumber: 9, index: 0 };
      };
      const result = adapter.updateKnowledgeCollectionV10({
        ...params, ackSignatures: [{ identityId: 1n, r: new Uint8Array(32), vs: new Uint8Array(32) }],
      });
      if (stage === 'unchanged') {
        await expect(result).resolves.toMatchObject({ success: true, hash: 'stub' });
        expect(host.signPreparedTransaction).toHaveBeenCalledWith(prepared);
      } else {
        await expect(result).rejects.toThrow('Hub bindings changed');
        expect(host.signPreparedTransaction).not.toHaveBeenCalled();
      }
      expect(host.ensureV10ApproveTrac).toHaveBeenCalledTimes(stage === 'wallet wait' ? 0 : 1);
      expect(host.prepareV10WithAllowanceRecovery).toHaveBeenCalledTimes(
        stage === 'preparation' || stage === 'unchanged' ? 1 : 0,
      );
    },
  );

  it('metadata-only update (no byte-size growth): digests match byte-for-byte', async () => {
    // newByteSize <= currentByteSize → growth validator skipped →
    // newTokenAmount == currentTokenAmount (carry-forward).
    const a = makeStubbedAdapter({
      contextGraphId,
      preUpdateMerkleRootCount,
      currentTokenAmount,
      currentByteSize: newByteSize, // equal → no growth
    });

    const adapterDigest = await a.computeV10UpdateAckDigest({
      kaId,
      newMerkleRoot,
      newByteSize,
      newMerkleLeafCount,
      mintAmount,
      burnTokenIds,
    });

    // Reproduce the
    // resolved newTokenAmount via getUpdateAckDigestFields so the
    // off-chain side uses the IDENTICAL value the publisher would pass.
    const fields = await a.getUpdateAckDigestFields({
      kaId,
      newByteSize,
      mintAmount,
      burnTokenIds,
    });
    expect(fields.contextGraphId).toBe(contextGraphId);
    expect(fields.preUpdateMerkleRootCount).toBe(preUpdateMerkleRootCount);

    const offChainDigest = computeUpdateACKDigest(
      TEST_CHAIN_ID,
      KAV10_ADDRESS,
      fields.contextGraphId,
      kaId,
      fields.preUpdateMerkleRootCount,
      newMerkleRoot,
      newByteSize,
      fields.newTokenAmount,
      fields.mintAmount,
      fields.burnTokenIds,
      BigInt(newMerkleLeafCount),
    );

    expect(Buffer.from(offChainDigest).equals(Buffer.from(adapterDigest))).toBe(true);
    expect(offChainDigest.length).toBe(32);
  });

  it('validates live chain id before computing an update ACK digest on static-network providers', async () => {
    const a = makeStubbedAdapter({
      contextGraphId,
      preUpdateMerkleRootCount,
      currentTokenAmount,
      currentByteSize: newByteSize,
    });
    const wrongLiveProvider = {
      // Static-network getNetwork would return the configured id; the digest
      // path must still validate the live endpoint via eth_chainId.
      getNetwork: async () => ({ chainId: TEST_CHAIN_ID }),
      send: async (method: string) => {
        if (method === 'eth_chainId') return '0x14a34';
        throw new Error(`unexpected RPC method ${method}`);
      },
    };
    (a as any).provider = wrongLiveProvider;
    (a as any).providers = [wrongLiveProvider];

    await expect(a.computeV10UpdateAckDigest({
      kaId,
      newMerkleRoot,
      newByteSize,
      newMerkleLeafCount,
      mintAmount,
      burnTokenIds,
    })).rejects.toThrow(/Configured chainId 31337 does not match RPC chainId 84532/);
  });

  it('with explicit user newTokenAmount: bound value flows into both digest paths', async () => {
    const a = makeStubbedAdapter({
      contextGraphId,
      preUpdateMerkleRootCount,
      currentTokenAmount,
      currentByteSize: newByteSize,
    });
    const userTokenAmount = 5000n;

    const fields = await a.getUpdateAckDigestFields({
      kaId,
      newByteSize,
      userProvidedNewTokenAmount: userTokenAmount,
      mintAmount,
      burnTokenIds,
    });
    // No growth + user override above carry-forward → resolved == user value.
    expect(fields.newTokenAmount).toBe(userTokenAmount);

    // Adapter digest using boundNewTokenAmount must equal the off-chain
    // digest built from the same resolved fields.
    const adapterDigest = await a.computeV10UpdateAckDigest({
      kaId,
      newMerkleRoot,
      newByteSize,
      newMerkleLeafCount,
      mintAmount,
      burnTokenIds,
      boundNewTokenAmount: fields.newTokenAmount,
    });
    const offChainDigest = computeUpdateACKDigest(
      TEST_CHAIN_ID,
      KAV10_ADDRESS,
      fields.contextGraphId,
      kaId,
      fields.preUpdateMerkleRootCount,
      newMerkleRoot,
      newByteSize,
      fields.newTokenAmount,
      fields.mintAmount,
      fields.burnTokenIds,
      BigInt(newMerkleLeafCount),
    );
    expect(Buffer.from(offChainDigest).equals(Buffer.from(adapterDigest))).toBe(true);
  });

  it('keeps legacy metadata-only updates free and signs their exact zero amount', async () => {
    const a = makeStubbedAdapter({ contextGraphId, preUpdateMerkleRootCount, currentTokenAmount: 0n, currentByteSize: newByteSize });
    const fields = await a.getUpdateAckDigestFields({ kaId, newByteSize, mintAmount, burnTokenIds });
    expect(fields.newTokenAmount).toBe(0n);
    const digest = await a.computeV10UpdateAckDigest({ kaId, newMerkleRoot, newByteSize, newMerkleLeafCount, mintAmount, burnTokenIds });
    // Independent Solidity layout: no floor at the contract's update boundary.
    const expected = ethers.solidityPackedKeccak256(
      ['uint256', 'uint256', 'address', 'uint256', 'uint256', 'uint256', 'bytes32', 'uint256', 'uint256', 'uint256', 'bytes32', 'uint256', 'bytes32', 'uint256'],
      [1n, TEST_CHAIN_ID, KAV10_ADDRESS, contextGraphId, kaId, preUpdateMerkleRootCount, newMerkleRoot, newByteSize, 0n, mintAmount,
        ethers.solidityPackedKeccak256(['uint256[]'], [burnTokenIds]), newMerkleLeafCount, ethers.ZeroHash, 0n],
    );
    expect(ethers.hexlify(digest)).toBe(expected);
  });

  it('recovers the operational signer from a peer-signed update digest', async () => {
    const a = makeStubbedAdapter({
      contextGraphId,
      preUpdateMerkleRootCount,
      currentTokenAmount,
      currentByteSize: newByteSize,
    });
    const fields = await a.getUpdateAckDigestFields({ kaId, newByteSize, mintAmount, burnTokenIds });
    const digest = computeUpdateACKDigest(
      TEST_CHAIN_ID,
      KAV10_ADDRESS,
      fields.contextGraphId,
      kaId,
      fields.preUpdateMerkleRootCount,
      newMerkleRoot,
      newByteSize,
      fields.newTokenAmount,
      fields.mintAmount,
      fields.burnTokenIds,
      BigInt(newMerkleLeafCount),
    );

    const peer = ethers.Wallet.createRandom();
    // EIP-191 personal_sign over the 32-byte digest — exactly what the
    // peer handler does (`signerWallet.signMessage(digest)`).
    const sig = ethers.Signature.from(await peer.signMessage(digest));
    const recovered = ethers.recoverAddress(ethers.hashMessage(digest), {
      r: sig.r,
      yParityAndS: sig.yParityAndS,
    });
    expect(recovered.toLowerCase()).toBe(peer.address.toLowerCase());
  });
});
