// SPDX-License-Identifier: Apache-2.0
import { resolveWithinAbort, ASSERTION_SEAL_PREDICATES, type AssertionSeal, contextGraphMetaUri, MemoryLayer, type GraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { tryWithKeyedLocks, withKeyedLocks, swmKaWriteLockKey } from './keyed-lock.js';
import { assertionLifecycleWriteLockKey } from './store-write-locks.js';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { VM_CURRENT_ASSERTION_PRED, WM_CURRENT_ASSERTION_PRED, SWM_CURRENT_ASSERTION_PRED, RESERVED_UAL_PRED, readGraphKnowledgeAssetMetadataEnvelope, toHex } from './metadata.js';
import { withOrderedAssets } from './materialization-lock-group.js';
import { withStableVmRead } from './catalog-vm-read.js';
import { SWM_SHARE_COMPLETE_PRED } from './shared-memory-author-seal.js';
import { workspaceHeadIncludesShareOperationId } from './workspace-operation-equivalence.js';
import type { KnowledgeAssetWorkspaceHead } from './workspace-resolution.js';

export interface QueuedPublicationTarget {
  readonly contextGraphId: string;
  readonly name: string;
  readonly agentAddress: string;
  readonly subGraphName?: string;
  readonly targetMetaGraphUri?: string;
  readonly graphScope: GraphKnowledgeAssetScope;
  readonly shareOperationId: string;
}

export interface SupersededRecovery {
  readonly signal?: AbortSignal;
  readonly onBusy: () => never;
  readonly checkDeadline: () => void;
  readonly withStableRead?: (graph: string, ual: string, read: () => Promise<void>, onBusy: () => never) => Promise<void>;
}

/** Recovery owns the queue claim. It cannot enqueue behind either writer. */
export async function withQueuedShareLocks(
  locks: Map<string, Promise<void>>, target: QueuedPublicationTarget,
  work: () => Promise<void>, recovery?: SupersededRecovery,
): Promise<void> {
  const { contextGraphId, subGraphName, name, agentAddress, graphScope } = target;
  const lifecycle = assertionLifecycleWriteLockKey(contextGraphId, name, agentAddress, subGraphName);
  const asset = swmKaWriteLockKey(contextGraphId, subGraphName, graphScope.ual);
  if (!recovery) return withKeyedLocks(locks, [lifecycle], () => withKeyedLocks(locks, [asset], work));
  recovery.checkDeadline();
  const result = await tryWithKeyedLocks(locks, [lifecycle, asset], work);
  if (!result.acquired) recovery.onBusy();
}

// A version alone does not identify a share. Accept every equivalent alias.
export function supersedesPublication(
  head: KnowledgeAssetWorkspaceHead, version: bigint, shareOperationId?: string,
): boolean {
  const current = BigInt(head.assertionVersion);
  return current > version || (current === version && shareOperationId !== undefined
    && !workspaceHeadIncludesShareOperationId(head, shareOperationId));
}

/** The clear removes the head that proves two share IDs equivalent.
 * Retain the confirmed alias for the subsequent locked lifecycle checks. */
export function publishedShareState(
  head: KnowledgeAssetWorkspaceHead | undefined, version: bigint, queuedId: string, claimedId?: string,
): { preserve: boolean; alias?: string } {
  if (head && supersedesPublication(head, version, queuedId)) return { preserve: true };
  if (claimedId === undefined || claimedId === queuedId) return { preserve: false };
  if (!head || BigInt(head.assertionVersion) !== version || !workspaceHeadIncludesShareOperationId(head, claimedId)) {
    return { preserve: true };
  }
  return { preserve: false, alias: claimedId };
}

// A missing decision is not proof that we may forget the obligation.
// The caller acknowledges this plan only once all locked work succeeds.
export function planQueuedStamp(
  target: QueuedPublicationTarget, current: Parameters<typeof queuedStamp>[1],
  bindings: readonly { p?: string; o?: string }[], decode: (value?: string) => string | undefined,
  retirementOnly: boolean,
) {
  const read = (predicate: string) => {
    const values = bindings.filter(row => row.p === predicate);
    if (values.length > 1) throw new Error(`Ambiguous lifecycle pointer for ${target.name}: ${predicate}`);
    return decode(values[0]?.o);
  };
  const decision = queuedStamp(target, current, read, retirementOnly);
  // A drained workspace can prove obsolescence but never authorize a write.
  const obsolete = !decision && retirementOnly && current.newerRoot
    && (current.headVersion !== undefined || (
      read('http://dkg.io/ontology/memoryLayer') === MemoryLayer.VerifiableMemory
      && read('http://dkg.io/ontology/publishedUal') === target.graphScope.ual
      && (read(RESERVED_UAL_PRED) ?? target.graphScope.ual) === target.graphScope.ual))
    && read(VM_CURRENT_ASSERTION_PRED)?.replace(/^0x/i, '').toLowerCase() === current.newerRoot
    && read('http://dkg.io/ontology/shareOperationId') !== target.shareOperationId;
  const outcome = decision ? 'completed' as const : obsolete ? 'obsolete' as const : undefined;
  // The last store delete may have committed before the process could
  // acknowledge the record. Require both the lifecycle and archive proof.
  const stamped = retirementOnly && decision?.archive && current.newerRoot
    && read('http://dkg.io/ontology/memoryLayer') === MemoryLayer.VerifiableMemory
    && read(VM_CURRENT_ASSERTION_PRED)?.replace(/^0x/i, '').toLowerCase() === current.newerRoot
    && !bindings.some(row => row.p === SWM_SHARE_COMPLETE_PRED);
  return { decision, outcome, stamped };
}

function queuedStamp(
  target: QueuedPublicationTarget,
  current: { root: string; prior?: string; newerRoot?: string; newerVersion?: bigint; newerShare: boolean; headVersion?: string },
  value: (predicate: string) => string | undefined, retirementOnly = false,
): { preserve: boolean; archive?: boolean; requireArchive?: boolean; stagedSuccessor?: boolean; inherited?: { wm?: string; swm?: string } } | undefined {
  const { root, prior, newerRoot, newerVersion, newerShare, headVersion } = current;
  const bare = (hex?: string) => hex?.replace(/^0x/i, '').toLowerCase();
  const vm = bare(value(VM_CURRENT_ASSERTION_PRED));
  const wm = bare(value(WM_CURRENT_ASSERTION_PRED));
  const layer = value('http://dkg.io/ontology/memoryLayer');
  const preserve = newerShare || layer === MemoryLayer.WorkingMemory || (wm !== undefined && wm !== bare(root));
  const swm = bare(value(SWM_CURRENT_ASSERTION_PRED));
  // Each absent pointer inherits VM independently, including SWM beneath a sealed WM draft.
  const inherited = preserve && vm && vm !== bare(newerRoot ?? root) && (!wm || !swm)
    ? { wm: wm ? undefined : vm, swm: swm ? undefined : vm } : undefined;
  const reserved = value(RESERVED_UAL_PRED);
  const published = value('http://dkg.io/ontology/publishedUal');
  if (!newerRoot) {
    // The exact version and root were verified under the materialization
    // lock. Direct predecessors can leave the name one version behind.
    if (vm && vm !== bare(prior) && vm !== bare(root)
      && (!prior || reserved !== target.graphScope.ual || (published && published !== reserved))) return;
    // A staged direct update can already have failed by the time this tail
    // runs. The next graph and the unchanged named claim are the evidence.
    const stagedSuccessor = preserve && headVersion !== undefined
      && BigInt(headVersion) === BigInt(target.graphScope.assertionVersion) + 1n
      && value('http://dkg.io/ontology/shareOperationId') === target.shareOperationId;
    // A direct successor owns a separate snapshot, not the named draft.
    // Keep its retirement record, but let VM seed a draft if submission fails.
    if (stagedSuccessor && layer === MemoryLayer.SharedWorkingMemory
      && reserved === target.graphScope.ual && (!published || published === reserved)
      && (!wm || wm === bare(root)) && (!swm || swm === bare(root) || swm === vm)) {
      // Gossip may not have written SWM yet. Require the active signed seal
      // before consuming these pointers, otherwise keep the draft untouched.
      return { preserve: false, stagedSuccessor, inherited };
    }
    return { preserve, inherited, stagedSuccessor };
  }
  if ((reserved && reserved !== target.graphScope.ual) || (published && published !== target.graphScope.ual)) {
    if (retirementOnly) return;
    throw new Error('Cannot repair the named lifecycle of a different publication');
  }
  // An update can restore an old root. A pointer alone also cannot prove
  // retirement finished if the last clear failed after the pointer write.
  // A deferred predecessor may already be editable in VM. Only its exact
  // successor can finish retirement, with the original claim and seal below.
  const deferred = retirementOnly && layer === MemoryLayer.VerifiableMemory && vm === bare(root)
    && reserved === target.graphScope.ual && published === reserved
    && newerVersion === BigInt(target.graphScope.assertionVersion) + 1n;
  const pending = (layer === MemoryLayer.SharedWorkingMemory || deferred) && (wm ?? vm) === bare(root);
  // Interrupted retirement can leave the old seal after the pointers have
  // converged. Still require the exact operation, workspace head and seal.
  // The ordered writer replaces VM before deleting and reinserting the
  // layer. A missing layer is repairable only with the archived signed seal.
  const interrupted = layer === undefined && vm === newerRoot && !!newerRoot
    && reserved === target.graphScope.ual && wm === bare(root) && swm === bare(root);
  const retry = (layer === MemoryLayer.VerifiableMemory || interrupted) && vm === newerRoot
    && (wm === undefined || wm === bare(root));
  const direct = (pending || retry) && headVersion !== undefined && BigInt(headVersion) === newerVersion
    && value('http://dkg.io/ontology/shareOperationId') === target.shareOperationId
    && ((swm ?? vm) === bare(root) || (retry && swm === undefined && wm === undefined));
  if (direct && interrupted) return { preserve: false, archive: true, requireArchive: true };
  if (retirementOnly && (!direct || (!reserved && !published))) {
    // A working draft excludes seal retirement. A newer durable confirmation
    // still owns VM for this exact name, even if the old tail never stamped it.
    if (reserved === target.graphScope.ual && layer === MemoryLayer.WorkingMemory && vm !== newerRoot) {
      return { preserve: true, inherited };
    }
    return;
  }
  if (!direct && vm === newerRoot) return;
  if (!reserved && !published) throw new Error('Cannot verify the name of the superseding publication');
  return { preserve: preserve && !direct, archive: direct, inherited: direct ? undefined : inherited };
}

/**
 * A later version can restore an earlier payload, so the named root alone
 * cannot order confirmations. Keep the durable version stable through the stamp.
 */
export function withCurrentConfirmation(
  store: TripleStore, target: QueuedPublicationTarget, root: string, write: (newerRoot?: string, newerVersion?: bigint) => Promise<void>,
  recovery?: SupersededRecovery,
): Promise<void> {
  const { contextGraphId, subGraphName, graphScope: { ual, assertionVersion } } = target;
  const canonical = contextGraphMetaUri(contextGraphId);
  const destination = target.targetMetaGraphUri ?? canonical;
  const read = (targetMetaGraphUri: string) => preflight(recovery, () =>
    readGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual, targetMetaGraphUri }));
  // Sync can copy a create into canonical VM, where direct updates advance
  // independently. Hold both confirmations stable through the named write.
  const check = async () => {
    let result = await read(destination);
    if (canonical !== destination) {
      const live = await read(canonical);
      if (live.state === 'invalid' || (live.state === 'confirmed' && live.envelope.subGraphName !== subGraphName)) {
        throw new Error('Cannot verify canonical publication before updating its lifecycle');
      }
      if (live.state === 'tentative' && (result.state !== 'confirmed'
        || live.envelope.subGraphName !== subGraphName || live.envelope.assertionVersion !== result.envelope.assertionVersion
        || toHex(live.envelope.merkleRoot) !== toHex(result.envelope.merkleRoot))) {
        throw new Error('Conflicting tentative record for the queued publication');
      }
      if (live.state === 'confirmed' && result.state === 'confirmed') {
        const a = live.envelope, b = result.envelope;
        if (b.subGraphName !== subGraphName || (a.assertionVersion === b.assertionVersion
          && toHex(a.merkleRoot) !== toHex(b.merkleRoot))) {
          throw new Error('Conflicting confirmations for the queued publication');
        }
        if (BigInt(a.assertionVersion) > BigInt(b.assertionVersion)) result = live;
      }
    }
    if (recovery) {
      recovery.checkDeadline();
      // The old transaction cannot authorize writing its version over the new
      // one. Only resume an exact retirement backed by a newer local proof.
      if (result.state !== 'confirmed' || result.envelope.subGraphName !== subGraphName
        || BigInt(result.envelope.assertionVersion) <= BigInt(assertionVersion)) return;
    }
    if (result.state !== 'confirmed' || result.envelope.subGraphName !== subGraphName) {
      throw new Error('Cannot verify confirmed publication before updating its lifecycle');
    }
    const current = BigInt(result.envelope.assertionVersion);
    if (current > BigInt(assertionVersion)) return write(toHex(result.envelope.merkleRoot), current);
    if (current !== BigInt(assertionVersion) || toHex(result.envelope.merkleRoot) !== root.replace(/^0x/i, '').toLowerCase()) {
      throw new Error('Confirmed version or content differs from the queued publication');
    }
    await write();
  };
  // Read-only with respect to VM. Keep the same lock order as VM writers and
  // hold both confirmations stable until the separate named lifecycle write settles.
  if (recovery?.withStableRead && destination === canonical) {
    return recovery.withStableRead(canonical, ual, check, recovery.onBusy);
  }
  return withOrderedAssets([{ metaGraph: destination, ual }, { metaGraph: canonical, ual }], check,
    (graph, id, next) => withStableVmRead(store, graph, id, next, { onBusy: recovery?.onBusy }));
}

/** Bound read-only preflight. Never abandon a write which has already started. */
export async function preflight<T>(recovery: SupersededRecovery | undefined, read: () => Promise<T>): Promise<T> {
  recovery?.checkDeadline();
  const signal = recovery?.signal;
  if (!signal) return read();
  // Some readers legitimately return null. Reserve the outer null for abort.
  const result = await resolveWithinAbort(async () => ({ value: await read() }), signal);
  if (!result) throw signal.reason ?? new Error('Recovery deadline reached');
  return result.value;
}

interface SealRecord { seal: AssertionSeal; subject: string; quads: Quad[] }

/** If a delete was torn, only remove surviving terms proved to belong to
 * the exact archived seal. A complete active record always takes priority. */
export async function retirementSeal(
  store: TripleStore, target: QueuedPublicationTarget, root: string, subject: string, archived: string,
  candidates: SealRecord[], partial: boolean, requireArchive = false,
): Promise<SealRecord | 'archived-only' | undefined> {
  const current = candidates.find(c => c.subject === subject);
  if (requireArchive) {
    const copy = candidates.find(c => c.subject === archived);
    if (!copy || !current || !Object.values(ASSERTION_SEAL_PREDICATES).every(predicate =>
      copy.quads.find(q => q.predicate === predicate)?.object === current.quads.find(q => q.predicate === predicate)?.object)) {
      throw new Error('Cannot repair an interrupted layer without the matching archived seal');
    }
  }
  const record = current ?? (partial ? candidates.find(c => c.subject === archived) : undefined);
  if (!record || record.seal.kaUal !== target.graphScope.ual
    || String(record.seal.assertionVersion) !== String(target.graphScope.assertionVersion)
    || toHex(record.seal.merkleRoot) !== root.replace(/^0x/i, '').toLowerCase()) return;
  if (current) return current;
  const graph = contextGraphMetaUri(target.contextGraphId);
  const result = await store.query(`CONSTRUCT { <${subject}> ?p ?o } WHERE { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
  if (result.type !== 'quads') throw new Error('Cannot read the active seal during recovery');
  const fields = new Set<string>(Object.values(ASSERTION_SEAL_PREDICATES));
  const remaining = result.quads.filter(row => fields.has(row.predicate));
  if (!remaining.length) return 'archived-only';
  if (remaining.some(row => !record.quads.some(q => q.predicate === row.predicate && q.object === row.object))) return;
  // A torn deletion may have removed either signature field. The exact
  // asset, version and root also identify this archived publication. Never
  // claim a successful repair if only ambiguous remnants survive.
  const fieldsLeft = new Set(remaining.map(row => row.predicate));
  const { ASSERTION_MERKLE_ROOT, AUTHOR_ATTESTATION_R, AUTHOR_ATTESTATION_VS, KA_UAL, ASSERTION_VERSION } = ASSERTION_SEAL_PREDICATES;
  const signature = fieldsLeft.has(AUTHOR_ATTESTATION_R) && fieldsLeft.has(AUTHOR_ATTESTATION_VS);
  const identity = fieldsLeft.has(KA_UAL) && fieldsLeft.has(ASSERTION_VERSION);
  if (!fieldsLeft.has(ASSERTION_MERKLE_ROOT) || (!signature && !identity)) {
    throw new Error('Cannot verify incomplete active seal against archived publication');
  }
  return record;
}
