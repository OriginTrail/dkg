// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { createSwmRecoveryMutationRuntimeV1 } from '../src/sync/requester/swm-recovery-apply.js';
import { MemoryWorkspaceSnapshotStore } from './_helpers/memory-workspace-snapshot-store.js';
import { CG, recoverySession, shareOf, shownShare, type RecoveryShare } from './_helpers/private-recovery.js';

type Assets = readonly { theirs: RecoveryShare; mine: RecoveryShare }[];

afterEach(() => { vi.restoreAllMocks(); });

/**
 * A member's recovery of four assets, of which a round has time for two. Two rounds go through all of them. The third
 * looks which ones are here and fetches the first two that are not again; the fourth fetches the third asset, completes,
 * and takes over what the round before it said of the first two. `before` runs before the first round, `between` before
 * the fourth. When nothing is missing the third round completes: `beforeWrite` runs between its look and its writes.
 * The last asset is new and is stored by the second round.
 */
async function recovery(sub: string | undefined, steps: {
  readonly before: (store: OxigraphStore, assets: Assets) => Promise<void>;
  readonly between?: (store: OxigraphStore, assets: Assets) => Promise<void>;
  readonly beforeWrite?: (store: OxigraphStore, assets: Assets) => Promise<void>;
  readonly isPublishOpen?: () => boolean;
}) {
  const store = new OxigraphStore();
  const start = Date.now();
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.spyOn(Date, 'now').mockImplementation(() => start + clock);
  const assets = await Promise.all([1, 2, 3, 4].map(async n => ({ theirs: await shareOf(n, 'theirs', sub), mine: await shareOf(n, 'mine', sub, '2026-12-20T00:00:00Z') })));
  const fresh = assets.at(-1)!.theirs;
  const others = assets.slice(0, -1);
  const snapshots = new MemoryWorkspaceSnapshotStore();
  for (const { theirs } of assets) await snapshots.putSnapshot(theirs);
  await steps.before(store, others);
  const mutation = createSwmRecoveryMutationRuntimeV1({ store, recordDrops: () => undefined, invalidateListContextGraphsCache: () => undefined });
  const served = assets.map(({ theirs }) => theirs);
  let rounds = 0;
  const executor = recoverySession(store, served, sub, {
    isPublishOpen: async () => steps.isPublishOpen?.() ?? false,
    createContextGraphSyncDeadline: () => { rounds += 1; return start + clock + 15; },
    privateRecoveryBudgetMs: 600_000,
    fetchSyncPages: async (_ctx, _peer, _cg, _swm, phase) => {
      if (rounds === 4 && phase === 'meta') await steps.between?.(store, others);
      const quads = phase === 'meta' ? served.flatMap(({ meta }) => meta) : [];
      return { quads, bytesReceived: 0, timedOut: false, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: true };
    },
    publicSnapshotStore: {
      putSnapshot: input => snapshots.putSnapshot(input),
      getSnapshot: async (ref) => { clock += 5; return snapshots.getSnapshot(ref); },
    },
    recoveryMutation: { ...mutation, ensureContextGraph: async (id) => { if (rounds === 3) await steps.beforeWrite?.(store, others); await mutation.ensureContextGraph(id); } },
  });
  const result = await executor.recoverPrivateTarget({ remotePeerId: 'peer-source', contextGraphId: CG });
  const state = { others: await Promise.all(others.map(({ theirs }) => shownShare(store, theirs))), fresh: await shownShare(store, fresh) };
  await store.close();
  expect(rounds).toBe(steps.beforeWrite ? 3 : 4);
  expect(state.fresh).toEqual(['theirs 4', 'theirs-4']);
  return { result, others: state.others };
}

describe.each([['the root graph', undefined], ['a sub-graph', 'reports']])('a private recovery of several rounds, in %s', (_where, sub) => {
  const publish = (which: 'mine' | 'theirs') => async (store: OxigraphStore, assets: Assets) => {
    for (const asset of assets) {
      await store.insert(asset[which].published);
      await store.dropGraph(asset[which].swm);
      await store.deleteByPattern({ graph: asset.mine.metaGraph, subject: `${asset.mine.ual}#dkg-swm-head` });
    }
  };
  const hold = async (store: OxigraphStore, assets: Assets) => { for (const { mine } of assets) await store.insert(mine.stored); };

  it('completes beside published assets, and stores nothing of them', async () => {
    const { result, others } = await recovery(sub, { before: publish('theirs') });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 4, leftForPublish: 0 });
    expect(others).toEqual([[], [], []]);
  });

  it('stores nothing of an asset whose publication ends while it runs', async () => {
    const { result, others } = await recovery(sub, { before: async () => undefined, beforeWrite: publish('theirs') });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 4, leftForPublish: 0 });
    expect(others).toEqual([[], [], []]);
  });

  it('keeps the shares that this node publishes, and counts the peer\'s as missing', async () => {
    const { result, others } = await recovery(sub, { before: hold, isPublishOpen: () => true });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 1, leftForPublish: 3 });
    expect(others).toEqual([1, 2, 3].map(n => [`mine ${n}`, `mine-${n}`]));
  });

  it('writes no head beside other content when the publish is refused between two rounds', async () => {
    let open = true;
    const { result, others } = await recovery(sub, { before: hold, isPublishOpen: () => open, between: async () => { open = false; } });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 1, leftForPublish: 2 });
    expect(others).toEqual([['mine 1', 'mine-1'], ['mine 2', 'mine-2'], ['theirs 3', 'theirs-3']]);
  });

  it('counts the peer\'s share as missing when this node\'s own is published between two rounds', async () => {
    let open = true;
    const { result, others } = await recovery(sub, {
      before: hold, isPublishOpen: () => open, between: async (store, assets) => { open = false; await publish('mine')(store, assets); },
    });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 1, leftForPublish: 2 });
    expect(others).toEqual([[], [], ['theirs 3', 'theirs-3']]);
  });
});
