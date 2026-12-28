import { describe, it, expect } from 'vitest';
import {
  TypedEventBus,
  encodePublishRequest,
  decodePublishRequest,
  decodePublishAck,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { PublishHandler, parseSimpleNQuads } from '../src/publish-handler.js';
import { ethers } from 'ethers';
import { computeStructuredKCRootV10 } from '../src/merkle.js';

const CONTEXT_GRAPH = 'agent-skills';
const GRAPH = `did:dkg:context-graph:${CONTEXT_GRAPH}`;

function q(s: string, p: string, o: string, g = GRAPH): Quad {
  return { subject: s, predicate: p, object: o, graph: g };
}

// No node serves the old publish protocol any more, but the handler still
// restores journaled publishes and confirms them from chain events.
describe('PublishHandler: confirming a stored publish from chain data', () => {
  const signerWallet = ethers.Wallet.createRandom();
  const imposterWallet = ethers.Wallet.createRandom();
  const CHAIN_ID = 'evm:31337';

  function buildSignedRequest(
    quads: Quad[],
    wallet: ethers.Wallet,
    claimedAddress: string,
    startKAId: number,
    endKAId: number,
  ) {
    // Structured KC root (PoS content-binding): flatten all public quads into one
    // V10 tree with the private sibling collapsed to the sentinel (no private data
    // here) — identical to what PublishHandler recomputes, so confirmPublish matches.
    const merkleRoot = computeStructuredKCRootV10(quads, []).root;

    const nquads = quads.map(
      (q) => `<${q.subject}> <${q.predicate}> ${q.object.startsWith('"') ? q.object : `<${q.object}>`} <${q.graph}> .`,
    ).join('\n');

    return { merkleRoot, nquads, wallet, claimedAddress, startKAId, endKAId };
  }

  async function signCommitment(
    merkleRoot: Uint8Array,
    publisherAddress: string,
    startKAId: number,
    endKAId: number,
    chainId: string,
    contextGraphId: string,
    wallet: ethers.Wallet,
  ) {
    const commitHash = ethers.solidityPackedKeccak256(
      ['bytes32', 'address', 'uint64', 'uint64', 'string', 'string'],
      [ethers.hexlify(merkleRoot), publisherAddress, startKAId, endKAId, chainId, contextGraphId],
    );
    const rawSig = await wallet.signMessage(ethers.getBytes(commitHash));
    const { r, yParityAndS } = ethers.Signature.from(rawSig);
    return { r: ethers.getBytes(r), vs: ethers.getBytes(yParityAndS) };
  }

  it('confirmPublish verifies on-chain data matches expectations', async () => {
    const store = new OxigraphStore();
    const bus = new TypedEventBus();
    const handler = new PublishHandler(store, bus);

    const testQuads = [q('did:dkg:agent:QmConfirm', 'http://schema.org/name', '"ConfirmBot"')];
    const { merkleRoot, nquads } = buildSignedRequest(
      testQuads, signerWallet, signerWallet.address, 5, 5,
    );

    const sig = await signCommitment(
      merkleRoot, signerWallet.address, 5, 5, CHAIN_ID, CONTEXT_GRAPH, signerWallet,
    );

    const ual = `did:dkg:${CHAIN_ID}/${signerWallet.address}/5`;
    const reqBytes = encodePublishRequest({
      ual,
      nquads: new TextEncoder().encode(nquads),
      contextGraphId: CONTEXT_GRAPH,
      kas: [{ tokenId: 1, rootEntity: 'did:dkg:agent:QmConfirm', privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: signerWallet.address,
      startKAId: 5,
      endKAId: 5,
      chainId: CHAIN_ID,
      publisherSignatureR: sig.r,
      publisherSignatureVs: sig.vs,
    });

    const ackData = await handler.handler(reqBytes, 'test-peer' as any);
    const ack = decodePublishAck(ackData);
    expect(ack.accepted).toBe(true);

    // Confirm with matching on-chain data
    const confirmed = await handler.confirmPublish(ual, {
      publisherAddress: signerWallet.address,
      merkleRoot,
      startKAId: 5n,
      endKAId: 5n,
    });
    expect(confirmed).toBe(true);
  });

  it('confirmPublish promotes tentative to confirmed in meta graph (no tentative left)', async () => {
    const store = new OxigraphStore();
    const bus = new TypedEventBus();
    const handler = new PublishHandler(store, bus);

    const testQuads = [q('did:dkg:agent:QmPromote', 'http://schema.org/name', '"PromoteBot"')];
    const { merkleRoot, nquads } = buildSignedRequest(
      testQuads, signerWallet, signerWallet.address, 7, 7,
    );

    const sig = await signCommitment(
      merkleRoot, signerWallet.address, 7, 7, CHAIN_ID, CONTEXT_GRAPH, signerWallet,
    );

    const ual = `did:dkg:${CHAIN_ID}/${signerWallet.address}/7`;
    const reqBytes = encodePublishRequest({
      ual,
      nquads: new TextEncoder().encode(nquads),
      contextGraphId: CONTEXT_GRAPH,
      kas: [{ tokenId: 1, rootEntity: 'did:dkg:agent:QmPromote', privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: signerWallet.address,
      startKAId: 7,
      endKAId: 7,
      chainId: CHAIN_ID,
      publisherSignatureR: sig.r,
      publisherSignatureVs: sig.vs,
    });

    await handler.handler(reqBytes, 'test-peer' as any);

    const metaGraph = `did:dkg:context-graph:${CONTEXT_GRAPH}/_meta`;
    let statusResult = await store.query(
      `SELECT ?status WHERE { GRAPH <${metaGraph}> { <${ual}> <http://dkg.io/ontology/status> ?status } }`,
    );
    expect(statusResult.type).toBe('bindings');
    if (statusResult.type === 'bindings') {
      const statuses = statusResult.bindings.map((b) => b['status']);
      expect(statuses).toContainEqual(expect.stringMatching(/tentative/));
    }

    const confirmed = await handler.confirmPublish(ual, {
      publisherAddress: signerWallet.address,
      merkleRoot,
      startKAId: 7n,
      endKAId: 7n,
    });
    expect(confirmed).toBe(true);

    statusResult = await store.query(
      `SELECT ?status WHERE { GRAPH <${metaGraph}> { <${ual}> <http://dkg.io/ontology/status> ?status } }`,
    );
    expect(statusResult.type).toBe('bindings');
    if (statusResult.type === 'bindings') {
      const statuses = statusResult.bindings.map((b) => b['status']);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatch(/confirmed/);
      expect(statuses.some((s) => s.includes('tentative'))).toBe(false);
    }
  });

  it('receiver recomputes same merkle root from parsed nquads as sender', async () => {
    const quads: Quad[] = [
      q('did:dkg:agent:QmRootMatch', 'http://schema.org/name', '"RootMatch"'),
      q('did:dkg:agent:QmRootMatch', 'http://schema.org/version', '"1"'),
    ];
    const { merkleRoot, nquads } = buildSignedRequest(
      quads, signerWallet, signerWallet.address, 11, 11,
    );

    const sig = await signCommitment(
      merkleRoot, signerWallet.address, 11, 11, CHAIN_ID, CONTEXT_GRAPH, signerWallet,
    );

    const reqBytes = encodePublishRequest({
      ual: `did:dkg:${CHAIN_ID}/${signerWallet.address}/11`,
      nquads: new TextEncoder().encode(nquads),
      contextGraphId: CONTEXT_GRAPH,
      kas: [
        { tokenId: 1, rootEntity: 'did:dkg:agent:QmRootMatch', privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 },
      ],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: signerWallet.address,
      startKAId: 11,
      endKAId: 11,
      chainId: CHAIN_ID,
      publisherSignatureR: sig.r,
      publisherSignatureVs: sig.vs,
    });

    const request = decodePublishRequest(reqBytes);
    const nquadsStr = new TextDecoder().decode(request.nquads);
    const parsedQuads = parseSimpleNQuads(nquadsStr);

    // Same structured root the handler computes over the full payload.
    const recomputedRoot = computeStructuredKCRootV10(parsedQuads, []).root;

    expect(recomputedRoot).toEqual(merkleRoot);
  });

  it('confirmPublish rejects when on-chain publisher address mismatches', async () => {
    const store = new OxigraphStore();
    const bus = new TypedEventBus();
    const handler = new PublishHandler(store, bus);

    const testQuads = [q('did:dkg:agent:QmMismatch', 'http://schema.org/name', '"MismatchBot"')];
    const { merkleRoot, nquads } = buildSignedRequest(
      testQuads, signerWallet, signerWallet.address, 10, 10,
    );

    const sig = await signCommitment(
      merkleRoot, signerWallet.address, 10, 10, CHAIN_ID, CONTEXT_GRAPH, signerWallet,
    );

    const ual = `did:dkg:${CHAIN_ID}/${signerWallet.address}/10`;
    const reqBytes = encodePublishRequest({
      ual,
      nquads: new TextEncoder().encode(nquads),
      contextGraphId: CONTEXT_GRAPH,
      kas: [{ tokenId: 1, rootEntity: 'did:dkg:agent:QmMismatch', privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: signerWallet.address,
      startKAId: 10,
      endKAId: 10,
      chainId: CHAIN_ID,
      publisherSignatureR: sig.r,
      publisherSignatureVs: sig.vs,
    });

    await handler.handler(reqBytes, 'test-peer' as any);

    // Try to confirm with a different publisher address
    const confirmed = await handler.confirmPublish(ual, {
      publisherAddress: imposterWallet.address,
      merkleRoot,
      startKAId: 10n,
      endKAId: 10n,
    });
    expect(confirmed).toBe(false);
  });
});
