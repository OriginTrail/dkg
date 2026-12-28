// SPDX-License-Identifier: Apache-2.0

import { MemoryLayer, assertionLifecycleUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { VM_CURRENT_ASSERTION_PRED } from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount, tryUpdateWithTouchedGraphs, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { STATE_PRED, buildNamedKaVmLifecycleMutation, type PublishedNamedKaVmLifecycleInput } from './internal/named-ka-vm-lifecycle-mutation.js';
import type { ObservedStoreMutation } from './internal/observed-store-mutation.js';

export type { PublishedNamedKaVmLifecycleInput } from './internal/named-ka-vm-lifecycle-mutation.js';
export type PublishedNamedKaVmLifecycleWriter = (input: PublishedNamedKaVmLifecycleInput) => Promise<void>;

/**
 * For a store that cannot do it in one step, which can fail after any row. What a retry goes by is written last: the
 * version, then the state. While the record does not name the version, or still has the asset as shared, it is written again.
 */
async function applyOrderedReplacements(store: TripleStore, plan: ReturnType<typeof buildNamedKaVmLifecycleMutation>): Promise<void> {
  const replace = async (quads: readonly Quad[]) => {
    for (const quad of quads) {
      await deleteByPatternWithoutCount(store, { subject: quad.subject, predicate: quad.predicate, graph: quad.graph });
      await store.insert([quad]);
    }
  };
  const ofPredicate = (predicate: string) => plan.replacements.filter(quad => quad.predicate === predicate);
  await replace(plan.replacements.filter(({ predicate }) => predicate !== VM_CURRENT_ASSERTION_PRED && predicate !== STATE_PRED));
  for (const removal of plan.deletions) await deleteByPatternWithoutCount(store, removal);
  if (plan.appendOnly.length) await store.insert([...plan.appendOnly]);
  await replace([...ofPredicate(VM_CURRENT_ASSERTION_PRED), ...ofPredicate(STATE_PRED)]);
}

/** Explicit compatibility writer; no store-identity discovery or wrapper traversal. */
export async function applyPublishedNamedKaVmLifecycle(
  store: TripleStore,
  input: PublishedNamedKaVmLifecycleInput,
): Promise<void> {
  await applyOrderedReplacements(store, buildNamedKaVmLifecycleMutation(input));
}

/**
 * After a confirmed publish. A draft that was opened while it ran stays a draft: marked as published, it could not be
 * shared any more. For a caller that holds the asset's lifecycle lock.
 */
export async function stampPublishedVersion(
  store: TripleStore, stamp: PublishedNamedKaVmLifecycleWriter, input: PublishedNamedKaVmLifecycleInput,
): Promise<void> {
  const lifecycle = assertionLifecycleUri(input.contextGraphId, input.agentAddress, input.name, input.subGraphName);
  const draft = await store.query(
    `ASK { GRAPH <${contextGraphMetaUri(input.contextGraphId)}> { <${lifecycle}> <http://dkg.io/ontology/memoryLayer> "${MemoryLayer.WorkingMemory}" } }`,
    { source: 'agent.publish.openedDraft' },
  );
  await stamp(draft.type === 'boolean' && draft.value ? { ...input, besideNewerContent: true } : input);
}

/** Compose over the configured decorated store and its observed fallback at agent construction. */
export function createPublishedNamedKaVmLifecycleWriter({ updateStore, fallbackStore, executeMutation }: {
  readonly updateStore: TripleStore;
  readonly fallbackStore: TripleStore;
  readonly executeMutation: ObservedStoreMutation;
}): PublishedNamedKaVmLifecycleWriter {
  return async input => {
    // Query and observer scope have one closed, validated source of truth.
    const plan = buildNamedKaVmLifecycleMutation(input);
    if (typeof updateStore.update === 'function' && await executeMutation(
      () => tryUpdateWithTouchedGraphs(updateStore, plan.sparql, [plan.graph], {
        source: 'agent.publish.namedKaVmLifecycle',
        writtenGraphs: [plan.graph],
      }),
      updated => updated,
      plan.mutation,
      'update',
    )) return;
    // Only absent or typed unsupported capability reaches this ordered path.
    await applyOrderedReplacements(fallbackStore, plan);
  };
}
