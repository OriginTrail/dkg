// SPDX-License-Identifier: Apache-2.0

/**
 * `/dkg/10.0.0/curator-node-proof/1`: ask a peer to prove that it is a node of
 * a Context Graph's curator (#2862).
 *
 * A member added to a private graph by wallet address only knows the graph's
 * id. A join request goes to one peer, so the member's node must first know
 * which peer is the curator's, and the `agents` directory cannot tell it:
 * anyone may write a profile there. An id of the form `<wallet>/<name>` names
 * the curator's wallet, so that wallet's signature over the answering peer's
 * id can.
 *
 * The question. It is a hash of the graph's id, the asking peer and the asked
 * peer. A node that does not hold the id cannot read it from the hash, though it
 * can confirm an id that it guesses, and cannot pass the question on to a third
 * node.
 *
 * The answer. A short-lived `AgentDelegation` by the curator's wallet to the
 * answering peer, with a scope no other delegation uses. Only the times and
 * the signature travel: the asker fills in the wallet, the graph and the peer
 * from what it knows itself (the id it subscribed to, and the peer its
 * connection authenticated). An answer that is forged, that is for another
 * graph or network, or that another peer obtained and replays therefore does
 * not verify.
 *
 * A refusal is always the same `not-found`, for "not my graph", "the wallet's
 * key is not on this node", "asked too often" and any error alike.
 *
 * The protocol is optional: a node without it does not advertise it.
 */

import { createHash } from 'node:crypto';
import {
  signAgentDelegation,
  verifyAgentDelegation,
  type SignedAgentDelegation,
} from './auth/agent-delegation.js';

export const PROTOCOL_CURATOR_NODE_PROOF = '/dkg/10.0.0/curator-node-proof/1';
const CURATOR_NODE_PROOF_VERSION = 1;
/** One version number and one 64-character hash. */
export const CURATOR_NODE_PROOF_MAX_REQUEST_BYTES = 256;
/** Two times and one 65-byte signature in hex. */
export const CURATOR_NODE_PROOF_MAX_RESPONSE_BYTES = 512;
/** How long an answer holds; the asker accepts no longer one. */
export const CURATOR_NODE_PROOF_VALIDITY_MS = 15 * 60_000;
/** How far the curator's clock may run ahead of the asker's. */
export const CURATOR_NODE_PROOF_CLOCK_SKEW_MS = 5 * 60_000;

const QUESTION = /^[0-9a-f]{64}$/;
const SIGNATURE = /^0x[0-9a-f]{130}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** What both sides of one question must agree on. */
export interface CuratorNodeProofContext {
  /** The chain deployment (network and contracts) the graph is registered on. */
  readonly deploymentId: string;
  readonly contextGraphId: string;
  readonly askingPeerId: string;
  readonly askedPeerId: string;
}

/** The part of an answer that travels. */
export interface CuratorNodeProof {
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly signature: string;
}

export type CuratorNodeProofResponse =
  | ({ readonly version: 1; readonly status: 'found' } & CuratorNodeProof)
  | { readonly version: 1; readonly status: 'not-found' | 'invalid-request' };

/** The hash a question carries. The JSON array keeps the parts apart. */
export function curatorNodeProofQuestion(context: CuratorNodeProofContext): string {
  return createHash('sha256')
    .update(JSON.stringify([
      'dkg.curator-node-proof.question.v1',
      context.deploymentId,
      context.contextGraphId,
      context.askingPeerId,
      context.askedPeerId,
    ]))
    .digest('hex');
}

/** Never equal to a join delegation's `sync:…` scope, so neither passes for the other. */
export function curatorNodeProofScope(deploymentId: string, contextGraphId: string): string {
  if (deploymentId.trim().length === 0) throw new Error('A curator node proof needs the chain deployment id');
  return `curator-node:deployment=${deploymentId}:${contextGraphId}`;
}

export async function signCuratorNodeProof(input: {
  readonly deploymentId: string;
  readonly contextGraphId: string;
  /** The peer that answers: this node. */
  readonly peerId: string;
  readonly curatorAddress: string;
  readonly curatorPrivateKey: string;
  readonly nowMs?: number;
}): Promise<CuratorNodeProof> {
  const issuedAtMs = input.nowMs ?? Date.now();
  const expiresAtMs = issuedAtMs + CURATOR_NODE_PROOF_VALIDITY_MS;
  const { signature } = await signAgentDelegation({
    agentAddress: input.curatorAddress,
    agentPrivateKey: input.curatorPrivateKey,
    scope: curatorNodeProofScope(input.deploymentId, input.contextGraphId),
    issuedAtMs,
    expiresAtMs,
    delegateePeerId: input.peerId,
  });
  return { issuedAtMs, expiresAtMs, signature };
}

/**
 * Whether `proof` shows that `peerId` is a node of the wallet `curatorAddress`
 * for this graph. `peerId` must be the peer the answer's connection
 * authenticated, and `curatorAddress` the wallet the graph's id names.
 */
export function verifiesCuratorNodeProof(proof: CuratorNodeProof, expected: {
  readonly deploymentId: string;
  readonly contextGraphId: string;
  readonly peerId: string;
  readonly curatorAddress: string;
  readonly nowMs?: number;
}): boolean {
  const lifetimeMs = proof.expiresAtMs - proof.issuedAtMs;
  // `verifyAgentDelegation` takes a missing expiry for "never expires".
  if (!(lifetimeMs > 0 && lifetimeMs <= CURATOR_NODE_PROOF_VALIDITY_MS)) return false;
  try {
    const scope = curatorNodeProofScope(expected.deploymentId, expected.contextGraphId);
    const delegation: SignedAgentDelegation = {
      agentAddress: expected.curatorAddress,
      scope,
      issuedAtMs: proof.issuedAtMs,
      expiresAtMs: proof.expiresAtMs,
      delegateePeerId: expected.peerId,
      signature: proof.signature,
    };
    verifyAgentDelegation(delegation, {
      expectedScope: scope,
      clockSkewMs: CURATOR_NODE_PROOF_CLOCK_SKEW_MS,
      ...(expected.nowMs === undefined ? {} : { nowMs: expected.nowMs }),
    });
    return true;
  } catch {
    return false;
  }
}

function strictRecord(bytes: Uint8Array, limit: number): Record<string, unknown> | undefined {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > limit) return undefined;
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function encodeCuratorNodeProofRequest(question: string): Uint8Array {
  if (!QUESTION.test(question)) throw new Error('Invalid curator node proof question');
  return encoder.encode(JSON.stringify({ version: CURATOR_NODE_PROOF_VERSION, question }));
}

/** The question of a well-formed version-1 request, else null. */
export function decodeCuratorNodeProofRequest(bytes: Uint8Array): string | null {
  const value = strictRecord(bytes, CURATOR_NODE_PROOF_MAX_REQUEST_BYTES);
  if (value === undefined || !hasExactKeys(value, ['version', 'question'])) return null;
  if (value.version !== CURATOR_NODE_PROOF_VERSION) return null;
  return typeof value.question === 'string' && QUESTION.test(value.question) ? value.question : null;
}

export function encodeCuratorNodeProofResponse(response: CuratorNodeProofResponse): Uint8Array {
  return encoder.encode(JSON.stringify(response));
}

/** The proof in a well-formed answer; null for every refusal and for anything malformed. */
export function decodeCuratorNodeProofResponse(bytes: Uint8Array): CuratorNodeProof | null {
  const value = strictRecord(bytes, CURATOR_NODE_PROOF_MAX_RESPONSE_BYTES);
  if (
    value === undefined
    || !hasExactKeys(value, ['version', 'status', 'issuedAtMs', 'expiresAtMs', 'signature'])
    || value.version !== CURATOR_NODE_PROOF_VERSION
    || value.status !== 'found'
  ) return null;
  const { issuedAtMs, expiresAtMs, signature } = value;
  if (!Number.isSafeInteger(issuedAtMs) || (issuedAtMs as number) <= 0) return null;
  if (!Number.isSafeInteger(expiresAtMs) || (expiresAtMs as number) <= 0) return null;
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return null;
  return { issuedAtMs: issuedAtMs as number, expiresAtMs: expiresAtMs as number, signature };
}

/** What answering needs of this node. */
export interface CuratorNodeProofSource {
  /** The chain deployment this node is on; undefined when the adapter names none. */
  deploymentId(): string | undefined;
  /** This node's own peer id. */
  peerId(): string;
  /** The graphs this node holds whose id names a wallet with a key on this node. */
  ownWalletGraphs(): Iterable<string>;
  /** The curator's wallet and key while that wallet still curates the graph here, else null. */
  curatorSigner(contextGraphId: string): Promise<{ readonly address: string; readonly privateKey: string } | null>;
  /** Counts one question of `peerId`; false when it asked too often. */
  allow(peerId: string): boolean;
}

/** Build the protocol handler. It never throws: every outcome is a response. */
export function createCuratorNodeProofHandler(
  source: CuratorNodeProofSource,
): (data: Uint8Array, peer: { toString(): string }) => Promise<Uint8Array> {
  const notFound = encodeCuratorNodeProofResponse({ version: 1, status: 'not-found' });
  const invalid = encodeCuratorNodeProofResponse({ version: 1, status: 'invalid-request' });
  return async (data, peer) => {
    const question = decodeCuratorNodeProofRequest(data);
    if (question === null) return invalid;
    try {
      const askingPeerId = peer.toString();
      if (!source.allow(askingPeerId)) return notFound;
      const deploymentId = source.deploymentId();
      if (deploymentId === undefined) return notFound;
      const peerId = source.peerId();
      for (const contextGraphId of source.ownWalletGraphs()) {
        const expected = curatorNodeProofQuestion({
          deploymentId, contextGraphId, askingPeerId, askedPeerId: peerId,
        });
        if (expected !== question) continue;
        const signer = await source.curatorSigner(contextGraphId);
        if (signer === null) return notFound;
        return encodeCuratorNodeProofResponse({
          version: 1,
          status: 'found',
          ...await signCuratorNodeProof({
            deploymentId,
            contextGraphId,
            peerId,
            curatorAddress: signer.address,
            curatorPrivateKey: signer.privateKey,
          }),
        });
      }
      return notFound;
    } catch {
      return notFound;
    }
  };
}
