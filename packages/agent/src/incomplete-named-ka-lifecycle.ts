// SPDX-License-Identifier: Apache-2.0
import { contextGraphLayerUri, createGraphKnowledgeAssetScope, MemoryLayer } from '@origintrail-official/dkg-core';
import { lifecycleFields } from './lifecycle-fields.js';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { readAssertionLifecycleCandidates, type KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';

const DKG = 'http://dkg.io/ontology/';
export type NamedKaLifecycleRecoveryFacts = Pick<KnowledgeAssetVmPublishRequest,
  'contextGraphId' | 'name' | 'subGraphName' | 'kaNumber' | 'kaUal' | 'assertionVersion'>
  & { shareOperationId?: string; sealMerkleRoot: string };

/** Only called after canonical transaction proof and exact VM materialization.
 * A descriptor's required state can be absent after an interrupted replacement;
 * the retained identity, version and VM root must independently prove its owner.
 */
export async function incompleteNamedKaLifecycleOwner(
  store: TripleStore, request: NamedKaLifecycleRecoveryFacts, lifecycleOwner: string,
  options: { allowPublishedState?: boolean } = {},
): Promise<string> {
  const refuse = (reason: string, cause?: unknown): never => {
    throw Object.assign(new Error(`Cannot repair published descriptor for "${request.name}": ${reason}`, { cause }), {
      code: 'KA_VM_RECOVERY_INCONSISTENT',
    });
  };
  if (!request.kaNumber || !request.kaUal || !request.assertionVersion
    || !/^(?:0x)?[0-9a-fA-F]{64}$/.test(request.sealMerkleRoot)) return refuse('incomplete recovery identity');
  let candidates;
  try { candidates = await readAssertionLifecycleCandidates(store, request.contextGraphId, lifecycleOwner, request.name, request.subGraphName); }
  catch (error) {
    if ((error as { code?: string } | null)?.code !== 'KA_WM_LIFECYCLE_CORRUPT') throw error;
    return refuse('invalid retained lifecycle reservation', error);
  }
  if (candidates.length !== 1) return refuse('missing or ambiguous lifecycle identity; retain the original job evidence');
  const candidate = candidates[0]!;
  const { one, literal } = lifecycleFields(candidate.record.bindings, refuse);
  const state = literal('state');
  if (state !== undefined && !(options.allowPublishedState && state === 'published')) {
    return refuse('state exists but the descriptor could not be resolved');
  }
  const published = literal('publishedUal');
  const layer = literal('memoryLayer');
  const graph = one(DKG + 'assertionGraph');
  const scope = createGraphKnowledgeAssetScope(request.kaUal, request.assertionVersion);
  if (scope.kaNumber !== request.kaNumber) return refuse('KA graph identity does not match the reservation');
  const permittedGraphs = [MemoryLayer.WorkingMemory, MemoryLayer.SharedWorkingMemory, MemoryLayer.VerifiableMemory]
    .map(layer => contextGraphLayerUri(request.contextGraphId, layer, scope.agentAddress, BigInt(scope.kaNumber), request.subGraphName));
  if ((published !== undefined && published !== request.kaUal)
    || layer !== 'VM' || (graph !== undefined && !permittedGraphs.includes(graph))) {
    return refuse('conflicting published identity or layer');
  }
  const attributedOwner = one('http://www.w3.org/ns/prov#wasAttributedTo');
  const expectedOwner = `did:dkg:agent:${lifecycleOwner}`;
  const matchesOwner = /^0x[0-9a-fA-F]{40}$/.test(lifecycleOwner)
    ? attributedOwner?.toLowerCase() === expectedOwner.toLowerCase() : attributedOwner === expectedOwner;
  if (literal('assertionName') !== request.name
    || !matchesOwner
    || candidate.record.number?.toString() !== request.kaNumber
    || literal('reservedUal') !== request.kaUal
    || literal('assertionVersion', 'integer') !== request.assertionVersion) {
    return refuse('retained name, author, reservation or version does not match the confirmed request');
  }
  const root = (value?: string) => value?.toLowerCase().replace(/^0x/, '');
  const confirmedRoot = root(request.sealMerkleRoot);
  if (root(literal('vmCurrentAssertion')) !== confirmedRoot) return refuse('missing or different confirmed VM pointer');
  for (const predicate of ['wmCurrentAssertion', 'swmCurrentAssertion']) {
    const value = literal(predicate);
    if (value !== undefined && root(value) !== confirmedRoot) return refuse('a newer local draft or share must be preserved');
  }
  const operation = literal('shareOperationId');
  if (request.shareOperationId !== undefined && operation !== undefined && operation !== request.shareOperationId) return refuse('a different share owns this lifecycle');
  return candidate.author;
}

/** History fills a missing SWM pointer from VM. During a delayed promotion,
 * only the exact consumed share can retire that inherited value. */
export async function ownsUnstampedShare(
  store: TripleStore, request: KnowledgeAssetVmPublishRequest, author: string,
): Promise<boolean> {
  const candidates = await readAssertionLifecycleCandidates(
    store, request.contextGraphId, author, request.name, request.subGraphName,
  );
  if (candidates.length !== 1 || candidates[0]!.author !== author) return false;
  const { literal } = lifecycleFields(candidates[0]!.record.bindings, reason => {
    throw Object.assign(new Error(reason), { code: 'KA_VM_RECOVERY_INCONSISTENT' });
  });
  return !!request.kaUal && literal('reservedUal') === request.kaUal
    && literal('memoryLayer') === MemoryLayer.SharedWorkingMemory
    && literal('shareOperationId') === request.shareOperationId
    && literal('swmCurrentAssertion') === undefined;
}
