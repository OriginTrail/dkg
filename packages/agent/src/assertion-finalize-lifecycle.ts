// SPDX-License-Identifier: Apache-2.0
import { ASSERTION_SEAL_PREDICATES, GRAPH_KA_CONTENT_SCOPE_VERSION, LegacyKnowledgeAssetReadOnlyError } from '@origintrail-official/dkg-core';
import { readSignedFinalizeCandidates, KA_ID_PRED, RESERVED_UAL_PRED, VM_CURRENT_ASSERTION_PRED } from '@origintrail-official/dkg-publisher';
import { parseFinalizeGuard } from './finalize-guard.js';
import type { PublicFinalizeOptions } from './assertion-finalize-types.js';
import type { TripleStore } from '@origintrail-official/dkg-storage';

const stripLifecycleLiteral = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  return String(value).replace(/^"/, '').replace(/"(\^\^<[^>]+>)?$/, '').trim();
};

export async function readFinalizeKaNumber(
  store: TripleStore, metaGraph: string, lifecycleUri: string, source: string,
): Promise<bigint | undefined> {
  const result = await store.query(
    `SELECT ?n WHERE { GRAPH <${metaGraph}> { <${lifecycleUri}> <${KA_ID_PRED}> ?n } } LIMIT 1`, { source },
  );
  const value = result.type === 'bindings' ? result.bindings[0]?.['n'] : undefined;
  return value === undefined ? undefined : BigInt(stripLifecycleLiteral(value)!);
}

/** Keep ordinary finalize's legacy literal handling; guarded callers already have a strict snapshot. */
export async function readFinalizeLifecycle(store: TripleStore, metaGraph: string, lifecycleUri: string, readReservedUal: boolean) {
  const lifecycleScopeResult = await store.query(
    `SELECT ?scope ?version ?vm WHERE { GRAPH <${metaGraph}> {
      OPTIONAL { <${lifecycleUri}> <${ASSERTION_SEAL_PREDICATES.CONTENT_SCOPE_VERSION}> ?scope }
      OPTIONAL { <${lifecycleUri}> <${ASSERTION_SEAL_PREDICATES.ASSERTION_VERSION}> ?version }
      OPTIONAL { <${lifecycleUri}> <${VM_CURRENT_ASSERTION_PRED}> ?vm }
    } } LIMIT 1`,
    { source: 'agent.assertionFinalize.lifecycleScope' },
  );
  const lifecycleScopeRow = lifecycleScopeResult.type === 'bindings'
    ? lifecycleScopeResult.bindings[0]
    : undefined;
  const persistedScopeVersion = stripLifecycleLiteral(lifecycleScopeRow?.['scope']);
  const persistedAssertionVersion = stripLifecycleLiteral(lifecycleScopeRow?.['version']);
  const hasConfirmedVm = lifecycleScopeRow?.['vm'] !== undefined;
  if (persistedScopeVersion !== String(GRAPH_KA_CONTENT_SCOPE_VERSION)) {
    throw new LegacyKnowledgeAssetReadOnlyError();
  }
  const number = await readFinalizeKaNumber(store, metaGraph, lifecycleUri, 'agent.assertionFinalize.existingKaId');
  let reservedUal: string | undefined;
  if (number !== undefined && readReservedUal) {
    const result = await store.query(
      `SELECT ?u WHERE { GRAPH <${metaGraph}> { <${lifecycleUri}> <${RESERVED_UAL_PRED}> ?u } } LIMIT 1`,
      { source: 'agent.assertionFinalize.reservedUal' },
    );
    if (result.type === 'bindings') reservedUal = stripLifecycleLiteral(result.bindings[0]?.['u']);
  }
  return { number, reservedUal, hasConfirmedVm, persistedAssertionVersion };
}

// Both the reservation read and the write must use the same caller selection.
export function snapshotFinalizeOptions(options: PublicFinalizeOptions = {}): PublicFinalizeOptions {
  const { agentAddress, subGraphName, guard, authorAgentAddress, authorSignTypedData, schemeVersion,
    preSignedAuthorAttestation: signed } = options;
  const copy = (bytes: Uint8Array) => bytes instanceof Uint8Array ? new Uint8Array(bytes) : bytes;
  return {
    agentAddress, subGraphName, authorAgentAddress, authorSignTypedData, schemeVersion,
    guard: guard === undefined ? undefined : parseFinalizeGuard(guard),
    preSignedAuthorAttestation: signed && {
      address: signed.address, reservedKaId: signed.reservedKaId,
      signature: { r: copy(signed.signature.r), vs: copy(signed.signature.vs) },
      expectedMerkleRoot: signed.expectedMerkleRoot && copy(signed.expectedMerkleRoot),
    },
  };
}

/** Recover the exact historical working-memory lane for this signed reservation.
 * An explicit caller lane cannot be redirected to a different address. */
export async function resolveSignedFinalizeAuthor(
  store: TripleStore, contextGraphId: string, name: string, fallback: string, options?: PublicFinalizeOptions,
): Promise<string> {
  const signed = options?.preSignedAuthorAttestation;
  const lane = options?.agentAddress ?? fallback;
  if (!signed || (options?.agentAddress && lane.toLowerCase() !== signed.address.toLowerCase())) return lane;
  const scope = options?.subGraphName;
  const lanes = await readSignedFinalizeCandidates(store, contextGraphId, signed.address, name, scope, lane);
  // Historical address spellings can have distinct reservations for
  // this name. Only a second claim on the signed slot is ambiguous.
  const owners = lanes.filter(candidate => candidate.author.toLowerCase() === signed.address.toLowerCase());
  const matching = owners.filter(({ record }) => record.number !== undefined
    && ((BigInt(signed.address) << 96n) | record.number) === signed.reservedKaId);
  if (matching.length > 1) throw Object.assign(new Error('Ambiguous signed reservation'), { code: 'KA_WM_LIFECYCLE_CORRUPT' });
  if (matching.length) return matching[0]!.phase === 'discarded' ? lane : matching[0]!.author;
  // For a first reservation, only infer an unnumbered, uniquely open draft.
  const open = owners.find(owner => owner.phase === 'created' && owner.record.number === undefined);
  return open && !lanes.some(candidate => candidate !== open && candidate.phase !== 'discarded') ? open.author : lane;
}
