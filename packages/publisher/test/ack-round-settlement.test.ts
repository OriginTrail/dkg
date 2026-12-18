import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { computePublishACKDigest, encodeStorageACK } from '@origintrail-official/dkg-core';
import { ACKCollector, type ACKCollectorDeps } from '../src/ack-collector.js';
import { QuorumUnmetError } from '../src/ack-errors.js';
import type { ACKRoundSettlement } from '../src/ack-round-settlement.js';
import { computeFlatKCMerkleLeafCountV10, computeFlatKCRootV10 } from '../src/merkle.js';

const CHAIN_ID = 31337n;
const KAV10 = '0x000000000000000000000000000000000000c10a';
const CG_ID = 42n;
const QUADS = [{ subject: 'urn:a', predicate: 'urn:p', object: 'urn:o', graph: 'urn:test' }];
const ROOT = computeFlatKCRootV10(QUADS, []);
const LEAVES = computeFlatKCMerkleLeafCountV10(QUADS, []);
const wallets = Array.from({ length: 4 }, () => ethers.Wallet.createRandom());

async function ackFrom(index: number): Promise<Uint8Array> {
  const digest = computePublishACKDigest(CHAIN_ID, KAV10, CG_ID, ROOT, 1n, 100n, 1n, 0n, BigInt(LEAVES));
  const signature = ethers.Signature.from(await wallets[index].signMessage(digest));
  return encodeStorageACK({
    merkleRoot: ROOT,
    coreNodeSignatureR: ethers.getBytes(signature.r),
    coreNodeSignatureVS: ethers.getBytes(signature.yParityAndS),
    contextGraphId: 'test-cg',
    nodeIdentityId: index + 1,
  });
}

function decline(code: string): Uint8Array {
  return encodeStorageACK({
    merkleRoot: new Uint8Array(), coreNodeSignatureR: new Uint8Array(), coreNodeSignatureVS: new Uint8Array(),
    contextGraphId: 'test-cg', nodeIdentityId: 0, declineCode: code, declineMessage: 'fixture decline',
  });
}

function collect(collector: ACKCollector) {
  return collector.collect({
    merkleRoot: ROOT, contextGraphId: CG_ID, contextGraphIdStr: 'test-cg', publisherPeerId: 'publisher',
    publicByteSize: 100n, isPrivate: false, kaCount: 1, rootEntities: ['urn:a'], chainId: CHAIN_ID,
    kav10Address: KAV10, merkleLeafCount: LEAVES, ackMode: { kind: 'public' }, requiredACKs: 3,
  });
}

function deps(overrides: Partial<ACKCollectorDeps>): ACKCollectorDeps {
  return {
    gossipPublish: async () => {},
    sendP2P: async (peerId) => ackFrom(Number(peerId.slice(-1))),
    getConnectedCorePeers: async () => ['peer-0', 'peer-1', 'peer-2'],
    sleep: async () => {},
    log: () => {},
    ...overrides,
  };
}

describe('ACK round settlement observer', () => {
  it('hands the observer the candidate array it was given, the ACKs and every outcome', async () => {
    const candidates = ['peer-0', 'peer-1', 'peer-2', 'peer-3'];
    const rounds: ACKRoundSettlement[] = [];
    const result = await collect(new ACKCollector(deps({
      getConnectedCorePeers: async () => candidates,
      sendP2P: (peerId) => peerId === 'peer-3' ? new Promise<Uint8Array>(() => {}) : ackFrom(Number(peerId.slice(-1))),
      verifyIdentity: async () => true,
      onRoundSettled: (round) => { rounds.push(round); },
    })));
    expect(result.acks).toHaveLength(3);
    expect(rounds).toHaveLength(1);
    const [round] = rounds;
    expect(round.candidates).toBe(candidates);
    expect(round.required).toBe(3);
    expect(round.identityVerified).toBe(true);
    expect(round.acks.map((ack) => [ack.peerId, ack.nodeIdentityId])).toEqual([
      ['peer-0', 1n], ['peer-1', 2n], ['peer-2', 3n],
    ]);
    expect(round.outcomes.map((outcome) => outcome.reason)).toEqual(['ACK', 'ACK', 'ACK', 'no_response']);
  });

  it('reports a round that missed quorum, without identity checks, before the error reaches the caller', async () => {
    const rounds: ACKRoundSettlement[] = [];
    const collection = collect(new ACKCollector(deps({
      getConnectedCorePeers: async () => ['peer-0', 'peer-1', 'peer-2'],
      sendP2P: async (peerId) => peerId === 'peer-0' ? ackFrom(0) : decline('SIGNER_NOT_REGISTERED'),
      onRoundSettled: (round) => { rounds.push(round); },
    })));
    await expect(collection).rejects.toBeInstanceOf(QuorumUnmetError);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].identityVerified).toBe(false);
    expect(rounds[0].acks).toHaveLength(1);
    expect(rounds[0].outcomes.map((outcome) => outcome.reason)).toEqual([
      'ACK', 'STORAGE_ACK_DECLINE:SIGNER_NOT_REGISTERED', 'STORAGE_ACK_DECLINE:SIGNER_NOT_REGISTERED',
    ]);
  });

  it('reports a pool below quorum as a round with no answers', async () => {
    const rounds: ACKRoundSettlement[] = [];
    await expect(collect(new ACKCollector(deps({
      getConnectedCorePeers: async () => ['peer-0'],
      onRoundSettled: (round) => { rounds.push(round); },
    })))).rejects.toBeInstanceOf(QuorumUnmetError);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].acks).toEqual([]);
    expect(rounds[0].outcomes).toEqual([{ peerId: 'peer-0', reason: 'no_response' }]);
  });

  it('keeps the round result when the observer throws', async () => {
    const logs: string[] = [];
    const result = await collect(new ACKCollector(deps({
      log: (message) => { logs.push(message); },
      onRoundSettled: () => { throw new Error('observer broke'); },
    })));
    expect(result.acks).toHaveLength(3);
    expect(logs).toContain('[ACKCollector] Round observer failed: observer broke');
  });
});
