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
import { RESERVED_UAL_PRED, computePrivateRootV10 as computePrivateRoot, readAssertionLifecycleRecord, type PromoteJob } from '@origintrail-official/dkg-publisher';
import type { PrivateContentStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { setTimeout as delay } from 'node:timers/promises';
import { stripLifecycleLiteral } from '../assertion-finalize-lifecycle.js';
import type { DKGAgent } from '../dkg-agent.js';
import { publishInProgress } from '../late-publish-record.js';
import { waitEnd } from './open-publish-wait.js';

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
 * Run `keep` under the lifecycle lock of a draft. A share holds that while it waits for its curator, and others can be
 * in line. Throws the retryable answer when the turn has not come at `endsAt`, and does not run `keep` any more then.
 */
async function inTurn(agent: DKGAgent, ual: string, endsAt: number, lockOf: readonly [string, string, string, string | undefined], keep: () => Promise<void>) {
  const turn = { hasCome: false, isOver: false };
  const kept: Promise<void> = agent.publisher['withAssertionLifecycleWriteLock'](...lockOf, async () => {
    if (turn.isOver) return;
    turn.hasCome = true;
    await keep();
  });
  const timer = new AbortController();
  try {
    await Promise.race([kept, delay(Math.max(0, endsAt - Date.now()), undefined, { ref: false, signal: timer.signal })]);
  } finally {
    timer.abort();
  }
  if (turn.hasCome) return kept;
  turn.isOver = true;
  throw Object.assign(publishInProgress(ual, `This node is still finalizing or sharing a draft of ${ual}, and an update waits for that. `
    + 'Nothing was changed. Try again in a few seconds.'), { retryable: true });
}

/**
 * Whether a share job can stay unfinished for good. A job that is bound to its draft is tried on without a limit, for
 * example while no curator answers, and a share that is too large is refused again each time. An update waits for neither.
 */
function canStayUnfinished({ state, attempt }: PromoteJob): boolean {
  return state === 'failed_retrying' ? attempt.count >= attempt.maxRetries
    : state === 'failed' && attempt.lastError?.classification === 'cap_exceeded';
}

/**
 * Call it before the content of version `scope` is written, and once the asset counts as being published: a finalize
 * that comes later waits for the update then. One that is running ends first; the wait for it counts from `arrivedAtMs`.
 */
export async function keepPrivatePartOfDraft(
  agent: DKGAgent, privateStore: PrivateContentStore, contextGraphId: string, scope: GraphKnowledgeAssetScope, subGraphName?: string,
  arrivedAtMs?: number,
): Promise<void> {
  const endsAt = waitEnd(arrivedAtMs);
  const metaGraph = assertSafeIri(contextGraphMetaUri(contextGraphId));
  for (const { name, agentAddress } of await readNamesOf(agent, contextGraphId, scope.ual, subGraphName)) {
    await inTurn(agent, scope.ual, endsAt, [contextGraphId, name, agentAddress, subGraphName], async () => {
      const seal = await readSeal(agent, metaGraph, assertSafeIri(contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName)));
      if (!seal || seal.kaUal !== scope.ual || seal.assertionVersion !== scope.assertionVersion) return;
      const { bindings } = await readAssertionLifecycleRecord(agent.store, contextGraphId, agentAddress, name, subGraphName);
      if (stripLifecycleLiteral(bindings.find(({ p }) => p === `${DKG}memoryLayer`)?.o) !== MemoryLayer.WorkingMemory) return;
      const job = await agent.publisher['promoteOwnershipReader']({ contextGraphId, assertionName: name, agentAddress, subGraphName });
      // The job shares the draft under the number that it has now.
      if (job && !canStayUnfinished(job)) {
        throw Object.assign(publishInProgress(scope.ual, `The share job ${job.jobId} of a draft of ${scope.ual} is not finished, and an update waits for that. `
          + 'Nothing was changed. Try again once it is done; a job that failed is started again with '
          + `\`dkg ka recover-share-job ${job.jobId}\`.`), { retryable: true });
      }
      if (!seal.privateMerkleRoot) return;
      const privatePart = await privateStore.getKnowledgeAssetPrivateTriples(contextGraphId, scope, subGraphName);
      const root = computePrivateRoot(privatePart);
      // Other content is there when an update was staged before and not published; the draft's part was kept then.
      if (!root || ethers.hexlify(root) !== ethers.hexlify(seal.privateMerkleRoot)) return;
      // A finalize that failed at its last step has left the draft as it was written there. No other content can be there:
      // whatever opens the draft again removes the seal first. The names of blank nodes differ, so it is replaced, not added to.
      await privateStore.deleteKnowledgeAssetPrivateDraft(contextGraphId, agentAddress, name, subGraphName);
      await privateStore.storeKnowledgeAssetPrivateDraftTriples(contextGraphId, agentAddress, name, privatePart, subGraphName);
    });
  }
}
