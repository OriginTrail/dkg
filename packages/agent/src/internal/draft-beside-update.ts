// SPDX-License-Identifier: Apache-2.0

/**
 * A finalized draft of an asset while the asset is updated directly.
 *
 * Finalizing moves the private part of a draft from the draft's own place to
 * the place of the version that it is going to be. A direct update gets the
 * same number and writes its own private part there. So the draft's private
 * part goes back to the draft's place first. That is also how a stop in the
 * middle of a finalize leaves it: the next share or finalize checks it against
 * the seal, and gives the draft the number after the update.
 */

import {
  MemoryLayer, assertSafeIri, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, parseAssertionSealQuads, sparqlString,
  type AssertionSeal, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { RESERVED_UAL_PRED, computePrivateRootV10 as computePrivateRoot, readAssertionLifecycleRecord } from '@origintrail-official/dkg-publisher';
import type { PrivateContentStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { stripLifecycleLiteral } from '../assertion-finalize-lifecycle.js';
import type { DKGAgent } from '../dkg-agent.js';

const DKG = 'http://dkg.io/ontology/';

/** The names under which this node has a record of the asset, each with the agent that it belongs to. */
async function readNamesOf(agent: DKGAgent, contextGraphId: string, ual: string, subGraphName?: string) {
  const found = await agent.store.query(
    `SELECT ?lifecycle ?name WHERE { GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> {
      ?lifecycle <${RESERVED_UAL_PRED}> ${sparqlString(ual)} ; <${DKG}assertionName> ?name } }`,
    { source: 'agent.update.namesOfAsset' },
  );
  return (found.type === 'bindings' ? found.bindings : []).flatMap(({ lifecycle, name: literal }) => {
    const name = stripLifecycleLiteral(literal)!;
    const agentAddress = lifecycle!.slice(0, -name.length - 1).split(':').at(-1)!;
    // The same asset in a sub-graph has its private part in another place.
    return assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName) === lifecycle ? [{ name, agentAddress }] : [];
  });
}

/** The seal of a draft, or undefined when there is none that can be read: such a draft cannot be shared either way. */
async function readSeal(agent: DKGAgent, metaGraph: string, subject: string): Promise<AssertionSeal | undefined> {
  const rows = await agent.store.query(`CONSTRUCT { <${subject}> ?p ?o } WHERE { GRAPH <${metaGraph}> { <${subject}> ?p ?o } }`,
    { source: 'agent.update.sealOfDraft' });
  try {
    return parseAssertionSealQuads(rows.type === 'quads' ? rows.quads : [], subject);
  } catch {
    return undefined;
  }
}

/**
 * Call it before the content of version `scope` is written, and once the asset counts as being published: a finalize
 * that comes later waits for the update then. It takes the lifecycle lock of the draft, so that one that is running ends first.
 */
export async function keepPrivatePartOfDraft(
  agent: DKGAgent, privateStore: PrivateContentStore, contextGraphId: string, scope: GraphKnowledgeAssetScope, subGraphName?: string,
): Promise<void> {
  const metaGraph = assertSafeIri(contextGraphMetaUri(contextGraphId));
  for (const { name, agentAddress } of await readNamesOf(agent, contextGraphId, scope.ual, subGraphName)) {
    await agent.publisher['withAssertionLifecycleWriteLock'](contextGraphId, name, agentAddress, subGraphName, async () => {
      const seal = await readSeal(agent, metaGraph, assertSafeIri(contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName)));
      if (!seal?.privateMerkleRoot || seal.kaUal !== scope.ual || seal.assertionVersion !== scope.assertionVersion) return;
      const { bindings } = await readAssertionLifecycleRecord(agent.store, contextGraphId, agentAddress, name, subGraphName);
      if (stripLifecycleLiteral(bindings.find(({ p }) => p === `${DKG}memoryLayer`)?.o) !== MemoryLayer.WorkingMemory) return;
      const privatePart = await privateStore.getKnowledgeAssetPrivateTriples(contextGraphId, scope, subGraphName);
      const root = computePrivateRoot(privatePart);
      // Other content is there when an update was staged before and not published; the draft's part was kept then.
      if (!root || ethers.hexlify(root) !== ethers.hexlify(seal.privateMerkleRoot)) return;
      await privateStore.storeKnowledgeAssetPrivateDraftTriples(contextGraphId, agentAddress, name, privatePart, subGraphName);
    });
  }
}
