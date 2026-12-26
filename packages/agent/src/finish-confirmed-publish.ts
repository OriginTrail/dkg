// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertSafeIri, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri,
  createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, parseAssertionSealQuads, type AssertionSeal,
} from '@origintrail-official/dkg-core';
import {
  SWM_SHARE_COMPLETE_PRED, assertionLifecycleWriteLockKey, readAssertionLifecycleRecord, readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  withKeyedLocks,
} from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount, type TripleStore } from '@origintrail-official/dkg-storage';
import { stripLifecycleLiteral } from './assertion-finalize-lifecycle.js';
import { packKnowledgeAssetIdFromIdentity } from './ka-identity.js';
import type { PublishedNamedKaVmLifecycleInput, PublishedNamedKaVmLifecycleWriter } from './named-ka-vm-lifecycle.js';

interface NamedAsset { contextGraphId: string; name: string; agentAddress: string; subGraphName?: string }

/**
 * Run the last step of a publish that the chain confirmed, when the node stopped before it or its store was too busy:
 * mark the asset as published. Returns whether it did. Otherwise nothing is written.
 */
export async function finishConfirmedPublish(host: {
  store: TripleStore; writeLocks: Map<string, Promise<void>>; stampPublishedLifecycle: PublishedNamedKaVmLifecycleWriter;
  /** Drops what the node keeps about transactions for this content: none is open any more. */
  forgetTransactions: (kaUal: string, merkleRoot: string) => Promise<void>;
}, asset: NamedAsset): Promise<boolean> {
  const { contextGraphId, name, agentAddress, subGraphName } = asset;
  return withKeyedLocks(host.writeLocks, [assertionLifecycleWriteLockKey(contextGraphId, name, agentAddress, subGraphName)], async () => {
    const published = await confirmedButNotMarked(host.store, asset);
    if (!published) return false;
    // First, because the marked asset is not looked at here again: its share is used up.
    await deleteByPatternWithoutCount(host.store, {
      graph: contextGraphMetaUri(contextGraphId), subject: assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName),
      predicate: SWM_SHARE_COMPLETE_PRED,
    });
    await host.stampPublishedLifecycle(published);
    // The asset is marked, so this must not fail it. What stays is dropped by the timer.
    await host.forgetTransactions(published.publishedUal!, published.merkleRoot).catch(() => undefined);
    return true;
  });
}

/**
 * The asset counts as shared, its shared copy is gone, and the confirmed record names the very version that the active
 * seal commits to. The record is written only after the confirmation, so this version is the published one.
 */
async function confirmedButNotMarked(store: TripleStore, asset: NamedAsset): Promise<PublishedNamedKaVmLifecycleInput | undefined> {
  const { contextGraphId, name, agentAddress, subGraphName } = asset;
  const { bindings, reservedUal } = await readAssertionLifecycleRecord(store, contextGraphId, agentAddress, name, subGraphName);
  const only = (field: string): string | undefined => {
    const rows = bindings.filter(row => row.p === `http://dkg.io/ontology/${field}`);
    return rows.length === 1 ? stripLifecycleLiteral(rows[0]!.o) : undefined;
  };
  if (only('state') !== 'promoted') return undefined;

  const subject = assertSafeIri(contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName));
  const sealRows = await store.query(
    `CONSTRUCT { <${subject}> ?p ?o } WHERE { GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> { <${subject}> ?p ?o } }`,
    { source: 'agent.finishConfirmedPublish.seal' },
  );
  let seal: AssertionSeal | undefined | null;
  try {
    seal = parseAssertionSealQuads(sealRows.type === 'quads' ? sealRows.quads : [], subject);
  } catch { /* A seal that cannot be read proves nothing. */ }
  if (seal?.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION || !seal.kaUal || !seal.assertionVersion
    || seal.kaUal !== reservedUal) return undefined;

  const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
  const confirmed = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual: scope.ual });
  const root = ethers.hexlify(seal.merkleRoot);
  if (confirmed.state !== 'confirmed' || confirmed.envelope.subGraphName !== subGraphName
    || String(confirmed.envelope.assertionVersion) !== scope.assertionVersion
    || ethers.hexlify(confirmed.envelope.merkleRoot) !== root) return undefined;

  const sharedCopy = assertSafeIri(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, scope, subGraphName));
  const resident = await store.query(`ASK { GRAPH <${sharedCopy}> { ?s ?p ?o } }`, { source: 'agent.finishConfirmedPublish.sharedCopy' });
  if (resident.type !== 'boolean' || resident.value) return undefined;

  const before = only('vmCurrentAssertion')?.toLowerCase().replace(/^0x/, '');
  return {
    ...asset, publishedUal: scope.ual, merkleRoot: root, packedKaId: packKnowledgeAssetIdFromIdentity(scope),
    priorAssertion: before && /^[0-9a-f]{64}$/.test(before) && before !== root.slice(2) ? before : undefined,
  };
}
