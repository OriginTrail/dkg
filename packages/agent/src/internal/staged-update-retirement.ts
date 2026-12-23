// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import type { DKGPublisher } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { PublishedNamedKaVmLifecycleWriter } from '../named-ka-vm-lifecycle.js';

type Target = Parameters<DKGPublisher['stampQueuedPublication']>[0];
interface Predecessor {
  readonly target: Target;
  readonly root: string;
  readonly prior?: string;
  readonly publishedUal: string;
}

// This persisted shape is independent of the publisher API. In particular,
// an alternate create destination never redirects direct-update recovery.
interface RetirementRecord {
  readonly target: {
    readonly contextGraphId: string;
    readonly subGraphName?: string;
    readonly agentAddress: string;
    readonly name: string;
    readonly shareOperationId: string;
  };
  readonly ual: string;
  readonly assertionVersion: string;
  readonly root: string;
  readonly prior?: string;
  readonly publishedUal: string;
}

function decodeRecord(value: unknown): RetirementRecord {
  const fields = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const required = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
  const digest = (v: unknown): v is string => required(v) && /^(0x)?[a-f0-9]{64}$/i.test(v);
  if (!fields(value) || !fields(value.target)) throw new Error('Invalid retirement record');
  const { contextGraphId, subGraphName, agentAddress, name, shareOperationId } = value.target;
  const { ual, assertionVersion, root, prior, publishedUal } = value;
  if (!required(ual) || !required(assertionVersion) || !required(publishedUal)
    || !required(contextGraphId) || !required(name) || !required(agentAddress) || !required(shareOperationId)
    || (subGraphName !== undefined && typeof subGraphName !== 'string')
    || !digest(root) || (prior !== undefined && !digest(prior))) throw new Error('Invalid retirement identity');
  return { target: { contextGraphId, subGraphName, agentAddress, name, shareOperationId },
    ual, assertionVersion, root, prior, publishedUal };
}

// Local control data only. Each exact obligation is one immutable quad, so
// acknowledging a stale read cannot delete a different pending operation.
const graph = 'urn:dkg:publisher:pending-retirement';
const predicate = graph + ':predecessor';
function key(cg: string, sub: string | undefined, ual: string): string {
  return graph + ':' + createHash('sha256').update(JSON.stringify([cg, sub, ual])).digest('hex');
}

export async function rememberQueuedPredecessor(store: TripleStore, previous: Predecessor): Promise<void> {
  const { graphScope: { ual, assertionVersion }, contextGraphId, subGraphName,
    agentAddress, name, shareOperationId } = previous.target;
  const subject = key(contextGraphId, subGraphName, ual);
  const value: RetirementRecord = { target: { contextGraphId, subGraphName, agentAddress, name, shareOperationId },
    ual, assertionVersion, root: previous.root, prior: previous.prior, publishedUal: previous.publishedUal };
  const object = '"' + Buffer.from(JSON.stringify(value)).toString('base64url') + '"';
  await store.insert([{ graph, subject, predicate, object }]);
}

interface RetirementHost {
  store: TripleStore;
  publisher: DKGPublisher;
  write: PublishedNamedKaVmLifecycleWriter;
  warn: (message: string) => void;
}

/** Run only local repair, never transaction submission. Direct confirmation
 * looks up one asset. On startup the dedicated graph contains only pending work. */
export async function recoverQueuedPredecessors(
  host: RetirementHost, asset?: { contextGraphId: string; subGraphName?: string; ual: string },
): Promise<void> {
  const { store, publisher, write, warn } = host;
  const id = asset && key(asset.contextGraphId, asset.subGraphName, asset.ual);
  const report = (error: unknown) => warn(`Deferred named publication cleanup failed: ${String(error)}`);
  try {
    const result = await store.query(`SELECT ?subject ?record WHERE { GRAPH <${graph}> {
      ${id ? 'VALUES ?subject { <' + id + '> }' : ''}
      ?subject <${predicate}> ?record
    } }`);
    if (result.type !== 'bindings') throw new Error('Expected pending retirement bindings');
    for (const { subject, record } of result.bindings) {
      try {
        if (!subject || !record || !/^"[A-Za-z0-9_-]+"$/.test(record)) throw new Error('Malformed retirement record');
        const value = decodeRecord(JSON.parse(Buffer.from(record.slice(1, -1), 'base64url').toString()));
        const graphScope = createGraphKnowledgeAssetScope(value.ual, value.assertionVersion);
        // Direct updates materialize in the graph's canonical VM destination,
        // including when the original queued create used an alternate graph.
        const { contextGraphId, subGraphName, name, agentAddress, shareOperationId } = value.target;
        const target: Target = { contextGraphId, subGraphName, name, agentAddress, shareOperationId, graphScope };
        if (subject !== key(contextGraphId, subGraphName, graphScope.ual)) throw new Error('Unexpected retirement subject');
        const packedKaId = (BigInt(graphScope.agentAddress) << 96n) | BigInt(graphScope.kaNumber);
        let checked = false;
        await publisher.stampQueuedPublication(target, value.root, value.prior, async (preserveDraft, newerRoot, inheritedRoots, retirement) => {
          if (!newerRoot) throw new Error('Expected the confirmed direct update');
          await write({ contextGraphId, agentAddress, name, subGraphName, publishedUal: value.publishedUal,
            packedKaId, priorAssertion: value.prior, merkleRoot: newerRoot,
            preserveDraft, inheritedRoots, retireOvertakenShare: retirement === 'retire' });
        }, undefined, { acknowledge: () => { checked = true; } });
        // No successor yet (e.g. a rejected direct update) leaves the marker intact.
        if (checked) await store.delete([{ graph, subject, predicate, object: record }]);
      } catch (error) { report(error); }
    }
  } catch (error) { report(error); }
}
