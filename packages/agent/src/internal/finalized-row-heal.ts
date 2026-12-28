// SPDX-License-Identifier: Apache-2.0

/**
 * GH#3134 — rows of an author's SWM inventory that have no shared-memory copy left, so that each
 * one fails every projection of the author's catalog. There are two kinds: the asset is finalized
 * and the node retired its copy (until the retirement removed such rows, a node kept them; an
 * update of a published asset in a private graph leaves the row of the version before), or the
 * asset was never published and the time of its share is up. The clean-up of shared memory does
 * not touch the inventory, so the second kind always ends here. A projection failure of that kind
 * sweeps them out, once per inventory head: one pass over the rows, one exact removal, and so one
 * inventory successor, per row.
 */
import type {
  ContextGraphIdV1,
  EvmAddressV1,
  SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import {
  KnowledgeAssetWorkspaceHeadCorruptError,
  readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  resolvePublishedKnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, storeLaneInflightLimit, type TripleStore } from '@origintrail-official/dkg-storage';

import { createMainThreadTimeSlice, yieldMainThread } from '../main-thread-time-slice.js';
import { mapWithConcurrencyDrained } from '../map-with-concurrency.js';
import type { ExpiredInventoryRowsV1 } from './expired-inventory-row.js';

/** A failed removal remains retryable; cancellation rejects the callback and drains the sweep. */
export type FinalizedRowRemovalOutcomeV1 = 'removed' | 'missing' | 'failed';
const ELIGIBILITY_BATCH_SIZE = 8;

/** Since the node started: the sweeps run, and the rows they removed. */
export interface FinalizedRowHealCountsV1 {
  readonly finalizedRowHealPasses: number;
  readonly finalizedRowsHealed: number;
}

/**
 * An unchanged inventory head is swept again after this long: whether a row may go also depends on
 * its asset's verified copy and shared copy, which change without the inventory changing. Each
 * sweep of the same head that takes nothing out doubles the pause, up to the longest one.
 */
export const FINALIZED_ROW_RESWEEP_INTERVAL_MS_V1 = 60_000;
export const FINALIZED_ROW_RESWEEP_MAX_INTERVAL_MS_V1 = 60 * 60_000;

interface FinalizedRowHealStateV1 {
  passes: number;
  rows: number;
  /** Per graph and author, the last inventory head whose every row a sweep examined, and when. */
  readonly sweptHeads: Map<string, Readonly<{ head: string; atMs: number; pauseMs: number }>>;
}

const STATES_V1 = new WeakMap<object, FinalizedRowHealStateV1>();

/** The counts once this node has run a sweep; until then there are none. */
export function finalizedRowHealCountsV1(owner: object): FinalizedRowHealCountsV1 | undefined {
  const state = STATES_V1.get(owner);
  return state === undefined ? undefined : Object.freeze({
    finalizedRowHealPasses: state.passes,
    finalizedRowsHealed: state.rows,
  });
}

/** Whether every row of this head was examined so short a while ago that another sweep would find the same. */
export function finalizedRowSweepRestsV1(
  owner: object,
  { contextGraphId, authorAddress, snapshot }: Readonly<{
    contextGraphId: string; authorAddress: string; snapshot: Readonly<{ head: Readonly<{ objectDigest: string }> }>;
  }>,
  now: () => number = Date.now,
): boolean {
  const swept = STATES_V1.get(owner)?.sweptHeads.get(`${contextGraphId}\n${authorAddress}`);
  return swept?.head === snapshot.head.objectDigest && now() - swept.atMs < swept.pauseMs;
}

/**
 * One pass over one inventory snapshot, unless its head was swept a short while ago
 * (`finalizedRowSweepRestsV1`): remove each row whose asset is finalized at or above
 * the row's version and has no shared-memory head left, and each row of an unpublished share that
 * has expired. The head counts as swept once every row
 * was examined and every eligible one removed, so a failed removal is tried again by the next
 * sweep. Rows that other work commits meanwhile belong to a newer head, which the caller's next
 * attempt sweeps. Answers how many rows went.
 */
export async function healFinalizedSwmInventoryRowsV1(
  owner: object,
  input: Readonly<{
    store: TripleStore;
    contextGraphId: ContextGraphIdV1;
    authorAddress: EvmAddressV1;
    snapshot: Readonly<{
      head: Readonly<{ objectDigest: string }>;
      rows: readonly Readonly<SwmAuthorInventoryRowV1>[];
    }>;
    /**
     * A finalized private lane places finalized assets from their verified copy, so their rows stay.
     * That copy is of the newest version only: the row of a version before it goes in this lane too.
     * An update of a published asset leaves such a row. The catalog keeps the entry it already has.
     */
    keepsFinalizedRows?: boolean;
    /** Which shares have expired; none do when it is absent. */
    expired?: ExpiredInventoryRowsV1;
    signal?: AbortSignal;
    /** One exact removal: the row, if it is still the inventory's, goes in its own successor. */
    removeRow: (row: Readonly<SwmAuthorInventoryRowV1>) => Promise<FinalizedRowRemovalOutcomeV1>;
    /**
     * Given when the snapshot holds only some of its head's rows: the ones that may go are removed
     * together, in one successor, and the head does not count as swept. Answers how many went. One
     * row alone goes through `removeRow`, and its failure rejects.
     */
    removePart?: (rows: readonly Readonly<SwmAuthorInventoryRowV1>[]) => Promise<number>;
    now?: () => number;
  }>,
): Promise<number> {
  let state = STATES_V1.get(owner);
  if (state === undefined) {
    state = { passes: 0, rows: 0, sweptHeads: new Map() };
    STATES_V1.set(owner, state);
  }
  const key = `${input.contextGraphId}\n${input.authorAddress}`;
  const now = input.now ?? Date.now;
  const head = input.snapshot.head.objectDigest;
  if (input.removePart === undefined && finalizedRowSweepRestsV1(owner, input, now)) return 0;
  if (input.snapshot.rows.length > 0) state.passes += 1;
  const graphManager = new GraphManager(input.store);
  let removed = 0;
  let failed = false;
  const giveOthersATurn = createMainThreadTimeSlice();
  const together: Readonly<SwmAuthorInventoryRowV1>[] = [];
  try {
    const eligible = async (row: Readonly<SwmAuthorInventoryRowV1>) => {
      input.signal?.throwIfAborted();
      const due = input.expired?.isDue(row) === true;
      const finalized = await finalizedVersionV1(input.store, input.contextGraphId, row);
      input.signal?.throwIfAborted();
      const version = BigInt(row.assertionVersion);
      if (finalized === undefined || finalized < version) return due && await input.expired!.isGone(row);
      if (input.keepsFinalizedRows === true && finalized === version) return false;
      return sharedCopyRetiredV1(input.store, graphManager, input.contextGraphId, row, input.signal);
    };
    // Each candidate moves between normal metadata and background workspace reads. Do not
    // oversubscribe either lane; a small queue must not make every retry overflow itself.
    const fallback = input.store.getPressureSnapshot?.() ? 1 : ELIGIBILITY_BATCH_SIZE;
    const concurrency = Math.min(ELIGIBILITY_BATCH_SIZE, storeLaneInflightLimit(input.store) ?? fallback,
      storeLaneInflightLimit(input.store, 'background') ?? fallback);
    for (let offset = 0; offset < input.snapshot.rows.length; offset += ELIGIBILITY_BATCH_SIZE) {
      const batch = input.snapshot.rows.slice(offset, offset + ELIGIBILITY_BATCH_SIZE);
      const candidates = await mapWithConcurrencyDrained(batch, concurrency, eligible);
      await giveOthersATurn();
      for (const [index, row] of batch.entries()) {
        input.signal?.throwIfAborted();
        if (input.removePart !== undefined) {
          if (candidates[index]) together.push(row);
          continue;
        }
        // Another removal may wait on a signer or commit. Recheck this candidate's current
        // metadata before its exact-row mutation; a shared copy may have returned meanwhile.
        if (!candidates[index] || !await eligible(row)) continue;
        input.signal?.throwIfAborted();
        const outcome = await input.removeRow(row);
        switch (outcome) {
          case 'removed': removed += 1; break;
          case 'missing': break;
          case 'failed': failed = true; break;
          default: {
            const unexpected: never = outcome;
            throw new Error(`Unexpected finalized-row removal outcome: ${String(unexpected)}`);
          }
        }
      }
    }
    // Collecting the part took a read or more for each row. Ask again right before the removal, as
    // above: a publish of a share may have started meanwhile, or its shared copy may have returned.
    const going: Readonly<SwmAuthorInventoryRowV1>[] = [];
    for (let offset = 0; offset < together.length; offset += ELIGIBILITY_BATCH_SIZE) {
      const batch = together.slice(offset, offset + ELIGIBILITY_BATCH_SIZE);
      const still = await mapWithConcurrencyDrained(batch, concurrency, eligible);
      await giveOthersATurn();
      going.push(...batch.filter((_, index) => still[index]));
    }
    input.signal?.throwIfAborted();
    if (going.length === 1) {
      const outcome = await input.removeRow(going[0]!);
      if (outcome === 'failed') throw new Error(`the inventory row of ${going[0]!.kaUal} could not be removed`);
      if (outcome === 'removed') removed = 1;
    } else if (going.length > 1) {
      // Signing the rest of a large inventory anew is one long step.
      await yieldMainThread();
      removed = await input.removePart!(going);
      await yieldMainThread();
    }
  } finally {
    state.rows += removed;
  }
  // A head with an eligible row that could not be removed stays eligible for the next sweep.
  if (!failed && input.removePart === undefined) {
    const before = state.sweptHeads.get(key);
    const pauseMs = before?.head === head
      ? Math.min(before.pauseMs * 2, FINALIZED_ROW_RESWEEP_MAX_INTERVAL_MS_V1) : FINALIZED_ROW_RESWEEP_INTERVAL_MS_V1;
    state.sweptHeads.set(key, Object.freeze({ head, atMs: now(), pauseMs }));
  }
  return removed;
}

/** The version of the row's asset that this node holds as finalized. */
async function finalizedVersionV1(
  store: TripleStore,
  contextGraphId: ContextGraphIdV1,
  row: Readonly<SwmAuthorInventoryRowV1>,
): Promise<bigint | undefined> {
  const stored = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, {
    contextGraphId,
    ual: row.kaUal,
  });
  return stored.state === 'confirmed' && stored.envelope.subGraphName === undefined
    ? BigInt(stored.envelope.assertionVersion)
    : undefined;
}

async function sharedCopyRetiredV1(
  store: TripleStore,
  graphManager: GraphManager,
  contextGraphId: ContextGraphIdV1,
  row: Readonly<SwmAuthorInventoryRowV1>,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    const head = await resolvePublishedKnowledgeAssetWorkspaceHead({
      store,
      graphManager,
      contextGraphId,
      kaUal: row.kaUal,
      queryOptions: {
        source: 'agent.rfc64.finalizedRowHeal.workspaceHead',
        priority: 'background',
        ...(signal === undefined ? {} : { signal }),
      },
    });
    // An asset has one shared copy: a head of a newer version has taken the place of the row's.
    return head === undefined || BigInt(head.assertionVersion) > BigInt(row.assertionVersion);
  } catch (error) {
    // A torn head is not a retired copy; the finalized twin's own step removes such heads.
    if (error instanceof KnowledgeAssetWorkspaceHeadCorruptError) return false;
    throw error;
  }
}
