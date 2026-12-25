// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, LegacyKnowledgeAssetReadOnlyError, MemoryLayer,
  createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { AssertionPromoteState } from './assertion-pull-source.js';
import type { ResolvedAssertionSource } from './assertion-seal-recovery.js';
import { readAssertionLifecycleRecord, type AssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { rdfLiteralLexicalValue } from './graph-metadata-envelope.js';
import { readConfirmedGraphKnowledgeAssetMetadataEnvelope } from './graph-metadata-reader.js';

const DKG = 'http://dkg.io/ontology/';

/** What the publisher does for a reopen, all under the lifecycle lock it already holds. */
export interface ReopenEmptyHost {
  store: TripleStore;
  inspectPromoteState(): Promise<AssertionPromoteState>;
  loadSeals(): Promise<ResolvedAssertionSource['loadedSeal'][]>;
  archiveSeal(seal: ResolvedAssertionSource['loadedSeal']): Promise<unknown>;
  clearActiveSeal(): Promise<void>;
  dropDraft(wmGraph: string): Promise<void>;
  createDraft(): Promise<unknown>;
}

export interface ReopenEmptyResult {
  kaUal: string;
  /** The confirmed version that the next one replaces. */
  assertionVersion: string;
}

/**
 * Reopen a published asset as an empty draft, for a caller that replaces its whole content. The next version needs
 * the asset's identity and its confirmed version, not its old content, so a published copy that no longer matches its
 * seal does not stand in the way. Nothing of that copy is read, and nothing of it gets into the draft.
 *
 * Every check comes before the first write. `assertionPullFrom` stays the way to edit the published content: it reads
 * the copy back and verifies it.
 */
export async function reopenPublishedAssertionEmpty(host: ReopenEmptyHost, input: {
  contextGraphId: string; name: string; agentAddress: string; subGraphName?: string;
}): Promise<ReopenEmptyResult> {
  const { contextGraphId, name, agentAddress, subGraphName } = input;
  const refuse = (reason: string) => Object.assign(
    new Error(`Cannot reopen "${name}" in context graph "${contextGraphId}" for a full replacement: ${reason}`),
    { code: 'KA_REOPEN_NOT_PUBLISHED' },
  );
  const state = await host.inspectPromoteState();
  if (state.kind !== 'mutable') throw state.error;

  const lifecycle = await readAssertionLifecycleRecord(
    host.store, contextGraphId, agentAddress, name, subGraphName, 'strict-reservation',
  );
  const one = (field: string): string => {
    const value = onlyValue(lifecycle, field);
    if (value === undefined) throw refuse(`its lifecycle record needs exactly one ${field}`);
    return value;
  };
  // A newer draft or share is not replaced here: only an asset whose latest state is the published one.
  if (one('memoryLayer') !== MemoryLayer.VerifiableMemory) throw refuse('its latest version is not published');
  if (one('contentScopeVersion') !== String(GRAPH_KA_CONTENT_SCOPE_VERSION)) throw new LegacyKnowledgeAssetReadOnlyError();
  if (!/^[0-9a-f]{64}$/i.test(one('vmCurrentAssertion'))) throw refuse('its published pointer is not a Merkle root');
  const scope = createGraphKnowledgeAssetScope(one('reservedUal'), one('assertionVersion'));
  if (one('reservedUal') !== scope.ual || lifecycle.number !== BigInt(scope.kaNumber)
    || (ethers.isAddress(agentAddress) && scope.agentAddress.toLowerCase() !== agentAddress.toLowerCase())) {
    throw refuse('its reservation names another asset');
  }

  // The record that the next update is checked and numbered from. It may name a newer version than the pointer, when
  // an update reached this node from the chain or a peer. The new content replaces that version all the same.
  const confirmed = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(host.store, { contextGraphId, ual: scope.ual });
  if (confirmed.state !== 'confirmed' || confirmed.envelope.subGraphName !== subGraphName) {
    throw refuse('this node has no confirmed record of it');
  }
  const { assertionVersion, merkleRoot } = confirmed.envelope;

  // Keep the seal of the confirmed version, as a pull does. Any other seal must not take its place.
  const root = ethers.hexlify(merkleRoot);
  const [confirmedSeal] = (await host.loadSeals())
    .filter(({ seal }) => seal.kaUal === scope.ual && ethers.hexlify(seal.merkleRoot) === root);
  if (confirmedSeal) await host.archiveSeal(confirmedSeal);
  await host.clearActiveSeal();
  await host.dropDraft(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.WorkingMemory, scope, subGraphName));
  await host.createDraft();
  return { kaUal: scope.ual, assertionVersion: String(assertionVersion) };
}

function onlyValue({ bindings }: AssertionLifecycleRecord, field: string): string | undefined {
  const values = bindings.filter(row => row.p === `${DKG}${field}`);
  return values.length === 1 ? rdfLiteralLexicalValue(values[0]!.o) ?? values[0]!.o : undefined;
}
