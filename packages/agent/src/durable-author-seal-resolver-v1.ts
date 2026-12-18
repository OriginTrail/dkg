// SPDX-License-Identifier: Apache-2.0

/** Resolve one strict durable author seal across equivalent EVM-address URI spellings. */

import {
  assertSafeIri,
  canonicalGraphScopedAuthorSealFromAssertionSealV1,
  computeCanonicalGraphScopedAuthorSealDigestV1,
  assertionSealArchiveSubjects,
  contextGraphAssertionUri,
  contextGraphMetaUri,
  contextGraphPrivateUri,
  contextGraphSubGraphPrivateUri,
  parseGraphScopedAssertionSealCandidate, parseGraphScopedAssertionSealStructure, parseContextGraphAssertionStorageUri,
  type AssertionSeal,
  type ContextGraphIdV1,
  type GraphScopedAssertionSealCandidate,
} from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';

export interface ResolveDurableGraphScopedAuthorSealCandidateParamsV1 {
  readonly store: TripleStore;
  readonly contextGraphId: ContextGraphIdV1;
  readonly agentAddress: string;
  readonly assertionCoordinate: string;
  readonly subGraphName?: string;
  readonly source: string;
  /** Exact committed version; permit its archived seal after reopening for editing. */
  readonly sealDigest?: string;
  readonly signal?: AbortSignal;
}

/**
 * RFC-64 control objects use lowercase EVM addresses, while the deployed seal
 * writer persists EIP-55 checksummed addresses in assertion-subject IRIs.
 * RDF IRIs are case-sensitive, so read both equivalent local spellings and
 * fail closed if both exist as independently valid strict seal subjects.
 */
export async function resolveDurableGraphScopedAuthorSealCandidateV1(
  params: ResolveDurableGraphScopedAuthorSealCandidateParamsV1,
): Promise<GraphScopedAssertionSealCandidate | undefined> {
  return resolveDurableSeal(params, parseGraphScopedAssertionSealCandidate);
}

export interface ConfirmedLifecycleSealEvidenceV1 {
  readonly seal: AssertionSeal;
  readonly lifecycleCoordinate: GraphScopedAssertionSealCandidate['coordinate'];
  readonly signingAuthor: string;
}
/** Exact-digest recovery authenticates a signer while preserving separate lifecycle placement. */
export async function resolveConfirmedLifecycleSealEvidenceV1(params: ResolveDurableGraphScopedAuthorSealCandidateParamsV1
  & { readonly sealDigest: string; readonly signingAuthor: string }): Promise<ConfirmedLifecycleSealEvidenceV1 | undefined> {
  return resolveDurableSeal(params, (rows, subject) => {
    const seal = parseGraphScopedAssertionSealStructure(rows, subject);
    const lifecycleCoordinate = parseContextGraphAssertionStorageUri(subject);
    if (!seal || !lifecycleCoordinate || seal.authorAddress.toLowerCase() !== params.signingAuthor.toLowerCase()) return undefined;
    return { seal, lifecycleCoordinate, signingAuthor: seal.authorAddress };
  });
}
type SealParser<T> = (rows: Parameters<typeof parseGraphScopedAssertionSealCandidate>[0], subject: string) => T | undefined;
async function resolveDurableSeal<T extends { seal: AssertionSeal }>(
  params: ResolveDurableGraphScopedAuthorSealCandidateParamsV1, parse: SealParser<T>,
): Promise<T | undefined> {
  const assertionUris = assertionUriSpellingsV1(params);
  const metaGraph = contextGraphMetaUri(params.contextGraphId);
  // sparql-scan-allow: R4 -- exact CG meta graph and at most two exact assertion IRIs are bound by VALUES
  const sealResult = await params.store.query(
    `CONSTRUCT { ?assertion ?p ?o } WHERE { GRAPH <${assertSafeIri(metaGraph)}> { VALUES ?assertion { ${assertionUris.map((assertionUri) => `<${assertSafeIri(assertionUri)}>`).join(' ')} } ?assertion ?p ?o } }`,
    { source: params.source, signal: params.signal },
  );
  const sealQuads = sealResult.type === 'quads' ? sealResult.quads : [];
  const candidates = assertionUris.flatMap((assertionUri) => {
    const candidate = parse(sealQuads, assertionUri);
    return candidate === undefined ? [] : [candidate];
  });
  if (candidates.length > 1) {
    throw new Error('durable assertion has ambiguous author seal subjects');
  }
  const active = candidates[0];
  if (params.sealDigest === undefined) return active;
  if (active && sealDigestOf(active.seal) === params.sealDigest) return active;
  return resolveArchivedSeal(params, parse);
}

function sealDigestOf(seal: AssertionSeal): string {
  return computeCanonicalGraphScopedAuthorSealDigestV1(canonicalGraphScopedAuthorSealFromAssertionSealV1(seal));
}

/** Reopening may leave both VM (or legacy SWM) and SWM archives.
 * An owed operation identifies its exact version by seal digest.
 */
export async function resolveArchivedGraphScopedAuthorSealCandidateV1(
  params: ResolveDurableGraphScopedAuthorSealCandidateParamsV1,
): Promise<GraphScopedAssertionSealCandidate | undefined> {
  return resolveArchivedSeal(params, parseGraphScopedAssertionSealCandidate);
}
async function resolveArchivedSeal<T extends { seal: AssertionSeal }>(
  params: ResolveDurableGraphScopedAuthorSealCandidateParamsV1, parse: SealParser<T>,
): Promise<T | undefined> {
  const assertionUris = assertionUriSpellingsV1(params);
  const archives = assertionUris.map(uri => ({ uri, ...assertionSealArchiveSubjects(uri) }));
  const slots = ['shared', 'original'] as const;
  const subjects = slots.flatMap(slot => archives.map(archive => `<${assertSafeIri(archive[slot])}>`));
  const recoveryGraph = params.subGraphName === undefined
    ? contextGraphPrivateUri(params.contextGraphId)
    : contextGraphSubGraphPrivateUri(params.contextGraphId, params.subGraphName);
  // sparql-scan-allow: R4 -- exact private partition graph and at most four exact archive IRIs are bound by VALUES
  const sealResult = await params.store.query(
    `CONSTRUCT { ?archive ?p ?o } WHERE { GRAPH <${assertSafeIri(recoveryGraph)}> { VALUES ?archive { ${subjects.join(' ')} } ?archive ?p ?o } }`,
    { source: params.source, signal: params.signal },
  );
  const sealQuads = sealResult.type === 'quads' ? sealResult.quads : [];
  const matches: T[] = [];
  for (const slot of slots) {
    // Never combine fields from two slots, or disambiguate conflicting owner
    // spellings within a slot by choosing whichever happens to match.
    const candidates = archives.flatMap(archive => {
      const assertionUri = archive.uri;
      const candidate = parse(
        sealQuads.filter(quad => quad.subject === archive[slot])
          .map(quad => ({ ...quad, subject: assertionUri })),
        assertionUri,
      );
      return candidate === undefined ? [] : [candidate];
    });
    // A conflicting spelling only disqualifies its own slot. Never use
    // the digest to choose between two candidates within a matching slot.
    if (params.sealDigest !== undefined && !candidates.some(candidate => {
      try { return sealDigestOf(candidate.seal) === params.sealDigest; }
      catch { return false; } // Legacy seals can lack the reserved KA ID.
    })) continue;
    if (candidates.length > 1) throw new Error('durable assertion has ambiguous archived author seal subjects');
    if (candidates[0]) matches.push(candidates[0]);
  }
  if (matches.length > 1 && params.sealDigest === undefined) {
    throw new Error('durable assertion needs an exact digest to select between archive slots');
  }
  return matches[0];
}

/** EVM owners have two equivalent spellings; peer-ID lifecycle owners are case-sensitive. */
function assertionUriSpellingsV1(
  params: ResolveDurableGraphScopedAuthorSealCandidateParamsV1,
): readonly string[] {
  const owners = /^0x[0-9a-fA-F]{40}$/.test(params.agentAddress)
    ? [params.agentAddress.toLowerCase(), ethers.getAddress(params.agentAddress)]
    : [params.agentAddress];
  return Object.freeze(Array.from(new Set(owners.map(owner => contextGraphAssertionUri(
    params.contextGraphId, owner, params.assertionCoordinate, params.subGraphName,
  )))));
}
