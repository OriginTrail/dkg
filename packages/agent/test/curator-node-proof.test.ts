// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { signAgentDelegation, verifyAgentDelegation } from '../src/auth/agent-delegation.js';
import {
  createCuratorNodeProofHandler,
  curatorNodeProofQuestion,
  curatorNodeProofScope,
  decodeCuratorNodeProofRequest,
  decodeCuratorNodeProofResponse,
  encodeCuratorNodeProofRequest,
  encodeCuratorNodeProofResponse,
  signCuratorNodeProof,
  verifiesCuratorNodeProof,
  CURATOR_NODE_PROOF_CLOCK_SKEW_MS,
  CURATOR_NODE_PROOF_MAX_REQUEST_BYTES,
  CURATOR_NODE_PROOF_MAX_RESPONSE_BYTES,
  CURATOR_NODE_PROOF_VALIDITY_MS,
  type CuratorNodeProofSource,
} from '../src/curator-node-proof.js';
import { joinDelegationScope } from '../src/dkg-agent-helpers.js';

const DEPLOYMENT = 'evm:31337/0x1111111111111111111111111111111111111111';
const CURATOR = ethers.Wallet.createRandom();
const GRAPH = `${CURATOR.address.toLowerCase()}/private-notes`;
const MEMBER_PEER = '12D3KooWMember';
const CURATOR_PEER = '12D3KooWCurator';
const NOW = 1_800_000_000_000;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/** Well-formed JSON, one byte over `limit`. */
const padded = (value: unknown, limit: number) => new TextEncoder().encode(JSON.stringify(value).padEnd(limit + 1));

const expected = {
  deploymentId: DEPLOYMENT, contextGraphId: GRAPH, peerId: CURATOR_PEER, curatorAddress: CURATOR.address, nowMs: NOW,
};
const proofBy = (overrides: Partial<Parameters<typeof signCuratorNodeProof>[0]> = {}) => signCuratorNodeProof({
  deploymentId: DEPLOYMENT,
  contextGraphId: GRAPH,
  peerId: CURATOR_PEER,
  curatorAddress: CURATOR.address,
  curatorPrivateKey: CURATOR.privateKey,
  nowMs: NOW,
  ...overrides,
});
/** A signature by the curator's wallet over a delegation of any other shape. */
async function signedAs(overrides: Partial<Parameters<typeof signAgentDelegation>[0]>) {
  const delegation = await signAgentDelegation({
    agentAddress: CURATOR.address,
    agentPrivateKey: CURATOR.privateKey,
    scope: curatorNodeProofScope(DEPLOYMENT, GRAPH),
    issuedAtMs: NOW,
    expiresAtMs: NOW + CURATOR_NODE_PROOF_VALIDITY_MS,
    delegateePeerId: CURATOR_PEER,
    ...overrides,
  });
  return {
    issuedAtMs: delegation.issuedAtMs, expiresAtMs: delegation.expiresAtMs ?? 0, signature: delegation.signature,
  };
}

describe('curator node proof', () => {
  it('accepts the curator wallet\'s signature over the answering peer', async () => {
    expect(verifiesCuratorNodeProof(await proofBy(), expected)).toBe(true);
  });

  it('accepts the wallet in any letter case', async () => {
    const proof = await proofBy();
    expect(verifiesCuratorNodeProof(proof, { ...expected, curatorAddress: CURATOR.address.toLowerCase() })).toBe(true);
  });

  it('refuses the answer of a node that does not hold the curator\'s wallet', async () => {
    const other = ethers.Wallet.createRandom();
    const forged = await proofBy({ curatorAddress: other.address, curatorPrivateKey: other.privateKey });
    expect(verifiesCuratorNodeProof(forged, expected)).toBe(false);
  });

  it('refuses a genuine answer that another peer replays', async () => {
    expect(verifiesCuratorNodeProof(await proofBy(), { ...expected, peerId: '12D3KooWReplayer' })).toBe(false);
  });

  it('refuses an answer for another graph of the same curator, and for another network', async () => {
    const otherGraph = `${CURATOR.address.toLowerCase()}/other`;
    expect(verifiesCuratorNodeProof(await proofBy({ contextGraphId: otherGraph }), expected)).toBe(false);
    expect(verifiesCuratorNodeProof(await proofBy({ deploymentId: 'evm:1/0x2' }), expected)).toBe(false);
  });

  it('holds from the skew allowed before its time until its expiry', async () => {
    const at = async (nowMs: number) => verifiesCuratorNodeProof(await proofBy(), { ...expected, nowMs });
    expect(await at(NOW - CURATOR_NODE_PROOF_CLOCK_SKEW_MS)).toBe(true);
    expect(await at(NOW - CURATOR_NODE_PROOF_CLOCK_SKEW_MS - 1)).toBe(false);
    expect(await at(NOW + CURATOR_NODE_PROOF_VALIDITY_MS - 1)).toBe(true);
    expect(await at(NOW + CURATOR_NODE_PROOF_VALIDITY_MS)).toBe(false);
  });

  it('refuses an answer without an expiry, and one that holds longer than allowed', async () => {
    expect(verifiesCuratorNodeProof(await signedAs({ expiresAtMs: undefined }), expected)).toBe(false);
    expect(verifiesCuratorNodeProof(
      await signedAs({ expiresAtMs: NOW + CURATOR_NODE_PROOF_VALIDITY_MS + 1 }), expected,
    )).toBe(false);
    expect(verifiesCuratorNodeProof(await signedAs({ expiresAtMs: NOW + CURATOR_NODE_PROOF_VALIDITY_MS }), expected)).toBe(true);
  });

  it('keeps proofs and join delegations apart in both directions', async () => {
    const joinScope = joinDelegationScope(DEPLOYMENT, GRAPH);
    expect(verifiesCuratorNodeProof(await signedAs({ scope: joinScope }), expected)).toBe(false);
    const proof = await proofBy();
    expect(() => verifyAgentDelegation({
      agentAddress: CURATOR.address, scope: joinScope, delegateePeerId: CURATOR_PEER, ...proof,
    }, { expectedScope: joinScope, nowMs: NOW })).toThrow(/signer mismatch/);
  });

  it('needs a deployment id to sign', async () => {
    await expect(proofBy({ deploymentId: ' ' })).rejects.toThrow(/deployment id/);
  });
});

describe('curator node proof messages', () => {
  const question = curatorNodeProofQuestion({
    deploymentId: DEPLOYMENT, contextGraphId: GRAPH, askingPeerId: MEMBER_PEER, askedPeerId: CURATOR_PEER,
  });

  it('changes the question with every part, and never carries the graph', () => {
    const base = { deploymentId: DEPLOYMENT, contextGraphId: GRAPH, askingPeerId: MEMBER_PEER, askedPeerId: CURATOR_PEER };
    const questions = new Set([
      question,
      curatorNodeProofQuestion({ ...base, deploymentId: 'evm:1/0x2' }),
      curatorNodeProofQuestion({ ...base, contextGraphId: `${GRAPH}2` }),
      curatorNodeProofQuestion({ ...base, askingPeerId: 'other' }),
      curatorNodeProofQuestion({ ...base, askedPeerId: 'other' }),
      // The parts are kept apart: moving a character between two of them is another question.
      curatorNodeProofQuestion({ ...base, askingPeerId: `${MEMBER_PEER}1`, askedPeerId: CURATOR_PEER.slice(1) }),
    ]);
    expect(questions.size).toBe(6);
    const request = text(encodeCuratorNodeProofRequest(question));
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(GRAPH)).slice(2);
    for (const secret of ['private-notes', CURATOR.address.slice(2).toLowerCase(), nameHash]) {
      expect(request.toLowerCase()).not.toContain(secret);
    }
  });

  it('round-trips a request and an answer within their limits', async () => {
    const request = encodeCuratorNodeProofRequest(question);
    expect(request.byteLength).toBeLessThanOrEqual(CURATOR_NODE_PROOF_MAX_REQUEST_BYTES);
    expect(decodeCuratorNodeProofRequest(request)).toBe(question);
    const proof = await proofBy();
    const response = encodeCuratorNodeProofResponse({ version: 1, status: 'found', ...proof });
    expect(response.byteLength).toBeLessThanOrEqual(CURATOR_NODE_PROOF_MAX_RESPONSE_BYTES);
    expect(decodeCuratorNodeProofResponse(response)).toEqual(proof);
  });

  it.each([
    ['nothing', new Uint8Array()],
    ['no JSON', new TextEncoder().encode('{')],
    ['an array', bytes([1])],
    ['another version', bytes({ version: 2, question })],
    ['an extra field', bytes({ version: 1, question, contextGraphId: GRAPH })],
    ['an upper-case hash', bytes({ version: 1, question: question.toUpperCase() })],
    ['a request padded over the limit', padded({ version: 1, question }, CURATOR_NODE_PROOF_MAX_REQUEST_BYTES)],
  ])('takes %s for no request', (_name, data) => {
    expect(decodeCuratorNodeProofRequest(data)).toBeNull();
  });

  it('takes refusals and malformed answers for no proof', async () => {
    const found = { version: 1, status: 'found', ...await proofBy() };
    for (const value of [
      { version: 1, status: 'not-found' },
      { version: 1, status: 'invalid-request' },
      { ...found, version: 2 },
      { ...found, status: 'ok' },
      { ...found, extra: true },
      { ...found, issuedAtMs: '1' },
      { ...found, issuedAtMs: 0 },
      { ...found, expiresAtMs: 1.5 },
      { ...found, expiresAtMs: null },
      { ...found, signature: '0x12' },
      { ...found, signature: undefined },
    ]) expect(decodeCuratorNodeProofResponse(bytes(value)), JSON.stringify(value)).toBeNull();
    expect(decodeCuratorNodeProofResponse(bytes(found))).not.toBeNull();
    expect(decodeCuratorNodeProofResponse(padded(found, CURATOR_NODE_PROOF_MAX_RESPONSE_BYTES))).toBeNull();
    expect(() => encodeCuratorNodeProofRequest('nonsense')).toThrow(/Invalid/);
  });
});

describe('curator node proof handler', () => {
  function source(overrides: Partial<CuratorNodeProofSource> = {}): CuratorNodeProofSource {
    return {
      deploymentId: () => DEPLOYMENT,
      peerId: () => CURATOR_PEER,
      ownWalletGraphs: () => [`${CURATOR.address.toLowerCase()}/first`, GRAPH],
      curatorSigner: async () => ({ address: CURATOR.address, privateKey: CURATOR.privateKey }),
      allow: () => true,
      ...overrides,
    };
  }
  const ask = async (
    overrides: Partial<CuratorNodeProofSource> = {},
    question: Partial<Parameters<typeof curatorNodeProofQuestion>[0]> = {},
    asker = MEMBER_PEER,
  ) => createCuratorNodeProofHandler(source(overrides))(
    encodeCuratorNodeProofRequest(curatorNodeProofQuestion({
      deploymentId: DEPLOYMENT, contextGraphId: GRAPH, askingPeerId: MEMBER_PEER, askedPeerId: CURATOR_PEER, ...question,
    })),
    { toString: () => asker },
  );

  it('answers a member that knows the graph with a proof of this node', async () => {
    const proof = decodeCuratorNodeProofResponse(await ask());
    expect(proof).not.toBeNull();
    expect(verifiesCuratorNodeProof(proof!, { ...expected, nowMs: Date.now() })).toBe(true);
  });

  it('answers every refusal with the same bytes', async () => {
    const refusals = await Promise.all([
      ask({}, { contextGraphId: `${GRAPH}-unknown` }),
      ask({}, { deploymentId: 'evm:1/0x2' }),
      // A question another peer asked, and one meant for another peer.
      ask({}, {}, '12D3KooWEavesdropper'),
      ask({}, { askedPeerId: '12D3KooWOther' }),
      ask({ curatorSigner: async () => null }),
      ask({ curatorSigner: async () => { throw new Error('store busy'); } }),
      ask({ curatorSigner: async () => ({ address: CURATOR.address, privateKey: ethers.Wallet.createRandom().privateKey }) }),
      ask({ ownWalletGraphs: () => { throw new Error('no agents'); } }),
      ask({ ownWalletGraphs: () => [] }),
      ask({ deploymentId: () => undefined }),
      ask({ allow: () => false }),
    ]);
    expect(new Set(refusals.map(text))).toEqual(new Set([JSON.stringify({ version: 1, status: 'not-found' })]));
  });

  it('spends nothing on a peer over its limit', async () => {
    const ownWalletGraphs = vi.fn(() => [GRAPH]);
    const allow = vi.fn(() => false);
    await ask({ allow, ownWalletGraphs });
    expect(allow).toHaveBeenCalledWith(MEMBER_PEER);
    expect(ownWalletGraphs).not.toHaveBeenCalled();
  });

  it('names a malformed request as such, whatever this node holds', async () => {
    const allow = vi.fn(() => true);
    const response = await createCuratorNodeProofHandler(source({ allow }))(bytes({ nope: 1 }), { toString: () => MEMBER_PEER });
    expect(text(response)).toBe(JSON.stringify({ version: 1, status: 'invalid-request' }));
    expect(allow).not.toHaveBeenCalled();
  });
});
