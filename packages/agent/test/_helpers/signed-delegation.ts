import { DKG_ONTOLOGY, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { signAgentDelegation } from '../../src/auth/agent-delegation.js';
import { joinDelegationScope } from '../../src/dkg-agent-helpers.js';
import { encodeSignedDelegation, SIGNED_DELEGATION_PREDICATE } from '../../src/private-graph-member-proof.js';

export const TEST_DEPLOYMENT = 'mock:31337';

/** The rows a curator stores for a delegation `agent` signed for this graph. */
export async function signedDelegationQuads(
  contextGraphId: string,
  agent: { readonly address: string; readonly privateKey: string },
  terms: { readonly peerId?: string; readonly opKey?: string; readonly issuedAtMs?: number; readonly expiresAtMs?: number;
    readonly deploymentId?: string; readonly signedForGraph?: string; readonly storedFor?: string },
): Promise<Quad[]> {
  const delegation = await signAgentDelegation({
    agentAddress: agent.address,
    agentPrivateKey: agent.privateKey,
    scope: joinDelegationScope(terms.deploymentId ?? TEST_DEPLOYMENT, terms.signedForGraph ?? contextGraphId),
    issuedAtMs: terms.issuedAtMs ?? Date.now() - 1_000,
    ...(terms.expiresAtMs === undefined ? {} : { expiresAtMs: terms.expiresAtMs }),
    ...(terms.peerId === undefined ? {} : { delegateePeerId: terms.peerId }),
    ...(terms.opKey === undefined ? {} : { delegateeOpKey: terms.opKey }),
  });
  const storedFor = (terms.storedFor ?? agent.address).toLowerCase();
  const subject = `did:dkg:agent-delegation:${contextGraphId}:${storedFor}`;
  const graph = contextGraphMetaGraphUri(contextGraphId);
  return [
    { subject, predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT, object: `"${storedFor}"`, graph },
    { subject, predicate: SIGNED_DELEGATION_PREDICATE, object: `"${encodeSignedDelegation(delegation)}"`, graph },
  ];
}
