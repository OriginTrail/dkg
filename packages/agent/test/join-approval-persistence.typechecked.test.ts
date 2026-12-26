// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { JoinApprovalWithdrawnError, persistJoinApprovalTransaction } from '../src/join-approval-persistence.js';
import { projectContextGraphSubscriptionPersistence, projectJoinApprovalSubscriptionRecord } from '../src/context-graph-subscription-policy.js';
import type { ContextGraphMembershipRecord, ContextGraphMembershipStore, ContextGraphSubscriptionRecord, ContextGraphSubscriptionStore, ContextGraphSub } from '../src/dkg-agent-types.js';

const membership: ContextGraphMembershipRecord = { contextGraphId: 'cg', principalType: 'node', principalId: 'peer', status: 'active' };
const subscription: ContextGraphSubscriptionRecord = { id: 'cg', subscribed: true, synced: false, syncScoped: true };
function fixture(existing = false) {
  const order: string[] = [];
  const oldMember = { ...membership, status: 'removed' as const, updatedAt: 1 };
  const oldSubscription = { ...subscription, subscribed: false };
  const membershipStore: ContextGraphMembershipStore = {
    loadAll: vi.fn(async () => existing ? [oldMember] : []),
    upsert: vi.fn(async () => { order.push('membership:save'); }),
    delete: vi.fn(async () => { order.push('membership:delete'); }),
  };
  const subscriptionStore: ContextGraphSubscriptionStore = {
    loadAll: vi.fn(async () => existing ? [oldSubscription] : []),
    load: vi.fn(async () => existing ? oldSubscription : null),
    save: vi.fn(async () => { order.push('subscription:save'); }),
    delete: vi.fn(async () => { order.push('subscription:delete'); }),
  };
  const input = { membershipStore, subscriptionStore, membership, subscriptionRecord: subscription,
    normalizePrincipal: (_type: unknown, id: string) => id, captureSubscriptionGuard: () => () => {} };
  return { input, membershipStore, subscriptionStore, oldMember, oldSubscription, order };
}

describe('join approval persistence transaction', () => {
  it('applies membership then subscription with one snapshot and one write per store', async () => {
    const f = fixture();
    await persistJoinApprovalTransaction(f.input);
    expect(f.order).toEqual(['membership:save', 'subscription:save']);
    expect(f.membershipStore.loadAll).toHaveBeenCalledOnce();
    expect(f.subscriptionStore.load).toHaveBeenCalledOnce();
    expect(f.subscriptionStore.loadAll).not.toHaveBeenCalled();
    expect(f.membershipStore.upsert).toHaveBeenCalledExactlyOnceWith({ ...membership, updatedAt: expect.any(Number) });
    expect(f.subscriptionStore.save).toHaveBeenCalledExactlyOnceWith(subscription);
  });

  for (const existing of [false, true]) {
    for (const failedStore of ['membership', 'subscription'] as const) {
      it(`compensates ${failedStore} failure with ${existing ? 'existing' : 'absent'} snapshots`, async () => {
        const f = fixture(existing);
        const failure = new Error('mutated then failed');
        const write = failedStore === 'membership' ? f.membershipStore.upsert : f.subscriptionStore.save;
        vi.mocked(write).mockImplementationOnce(async () => { f.order.push(`${failedStore}:failed`); throw failure; });
        await expect(persistJoinApprovalTransaction(f.input)).rejects.toBe(failure);
        const restore = existing ? 'save' : 'delete';
        expect(f.order).toEqual(failedStore === 'membership'
          ? ['membership:failed', `membership:${restore}`]
          : ['membership:save', 'subscription:failed', `subscription:${restore}`, `membership:${restore}`]);
        if (existing) {
          expect(f.membershipStore.upsert).toHaveBeenLastCalledWith(f.oldMember);
          if (failedStore === 'subscription') expect(f.subscriptionStore.save).toHaveBeenLastCalledWith(f.oldSubscription);
        } else {
          expect(f.membershipStore.delete).toHaveBeenCalledWith('cg', 'node', 'peer');
          if (failedStore === 'subscription') expect(f.subscriptionStore.delete).toHaveBeenCalledWith('cg');
        }
      });
    }
  }

  it('reports both rollback failures after the original failure and still attempts every rollback', async () => {
    const f = fixture();
    const original = new Error('save failed');
    const subscriptionRollback = new Error('subscription rollback');
    const memberRollback = new Error('membership rollback');
    vi.mocked(f.subscriptionStore.save).mockRejectedValueOnce(original);
    vi.mocked(f.subscriptionStore.delete).mockRejectedValueOnce(subscriptionRollback);
    vi.mocked(f.membershipStore.delete).mockRejectedValueOnce(memberRollback);
    await expect(persistJoinApprovalTransaction(f.input)).rejects.toMatchObject({
      errors: [original, subscriptionRollback, memberRollback],
      message: 'save failed; join-approval rollback failed: subscription rollback; membership rollback',
    });
  });

  it('falls back to loadAll when subscription load is absent', async () => {
    const f = fixture(true);
    delete f.subscriptionStore.load;
    await persistJoinApprovalTransaction(f.input);
    expect(f.subscriptionStore.loadAll).toHaveBeenCalledOnce();
  });

  it('does not invent a rollback for a legacy membership store without loadAll', async () => {
    const f = fixture();
    delete f.membershipStore.loadAll;
    const failure = new Error('failed');
    vi.mocked(f.subscriptionStore.save).mockRejectedValueOnce(failure);
    await expect(persistJoinApprovalTransaction(f.input)).rejects.toBe(failure);
    expect(f.membershipStore.upsert).toHaveBeenCalledOnce();
    expect(f.membershipStore.delete).not.toHaveBeenCalled();
  });

  it('supports either optional store and the storeless path', async () => {
    for (const stores of ['none', 'membership', 'subscription']) {
      const f = fixture();
      await persistJoinApprovalTransaction({ ...f.input,
        membershipStore: stores === 'membership' ? f.membershipStore : undefined,
        subscriptionStore: stores === 'subscription' ? f.subscriptionStore : undefined,
      });
      expect(f.order).toEqual(stores === 'none' ? [] : [`${stores}:save`]);
    }
  });

  it('refuses a changed binding before either mutation, without compensating untouched rows', async () => {
    const f = fixture();
    const failure = new Error('binding changed');
    await expect(persistJoinApprovalTransaction({ ...f.input, captureSubscriptionGuard: () => () => { throw failure; } })).rejects.toBe(failure);
    expect(f.order).toEqual([]);
  });

  it.each([true, false])('stores nothing once the user has chosen otherwise (subscription store: %s)', async (stored) => {
    const f = fixture();
    const left = new JoinApprovalWithdrawnError('cg');
    // The changed subscription would fail the other guard too, as a change to try again after.
    await expect(persistJoinApprovalTransaction({ ...f.input,
      subscriptionStore: stored ? f.subscriptionStore : undefined,
      assertChoiceKept: () => { throw left; },
      captureSubscriptionGuard: () => () => { throw new Error('changed'); },
    })).rejects.toBe(left);
    expect(f.order).toEqual([]);
  });

  for (const existing of [false, true]) {
    it(`takes both rows back when the user chose otherwise during the writes, with ${existing ? 'existing' : 'absent'} snapshots`, async () => {
      const f = fixture(existing);
      const left = new JoinApprovalWithdrawnError('cg');
      const assertChoiceKept = () => { if (f.order.length > 0) throw left; };
      await expect(persistJoinApprovalTransaction({ ...f.input, assertChoiceKept })).rejects.toBe(left);
      const restore = existing ? 'save' : 'delete';
      expect(f.order).toEqual(['membership:save', 'subscription:save', `subscription:${restore}`, `membership:${restore}`]);
      if (existing) {
        expect(f.membershipStore.upsert).toHaveBeenLastCalledWith(f.oldMember);
        expect(f.subscriptionStore.save).toHaveBeenLastCalledWith(f.oldSubscription);
      }
    });
  }

  it('does not write after a snapshot read fails', async () => {
    const f = fixture();
    const failure = new Error('read failed');
    vi.mocked(f.subscriptionStore.load!).mockRejectedValueOnce(failure);
    await expect(persistJoinApprovalTransaction(f.input)).rejects.toBe(failure);
    expect(f.order).toEqual([]);
  });

  it('projects every durable field identically for ordinary and approved member intent', () => {
    const sub: ContextGraphSub = { name: 'name', syncMode: 'always-on', subscribed: true, synced: true,
      sharedMemorySynced: true, metaSynced: true, onChainId: '5', onChainHash: 'hash', lastReconciledOrdinal: 7, coreHosted: true };
    const expected = { id: 'cg', name: 'name', subscribed: true, synced: true,
      sharedMemorySynced: true, metaSynced: true, onChainId: '5', onChainHash: 'hash',
      lastReconciledOrdinal: 7, coreHosted: true, syncScoped: true };
    expect(projectJoinApprovalSubscriptionRecord('cg', sub)).toEqual(expected);
    expect(projectContextGraphSubscriptionPersistence({ contextGraphId: 'cg', subscription: sub, syncScoped: true }))
      .toEqual({ action: 'save', persistMemberIntent: true, record: expected });
  });

  it('stores an approved on-demand subscription only as the hosting of a Core', () => {
    const onDemand: ContextGraphSub = { name: 'name', syncMode: 'on-demand', subscribed: true, synced: true,
      sharedMemorySynced: true, metaSynced: true, onChainId: '5', onChainHash: 'hash', lastReconciledOrdinal: 7 };
    expect(projectJoinApprovalSubscriptionRecord('cg', onDemand)).toBeNull();
    expect(projectJoinApprovalSubscriptionRecord('cg', { ...onDemand, coreHosted: true })).toEqual({
      id: 'cg', name: 'name', subscribed: false, synced: false, sharedMemorySynced: false, metaSynced: false,
      onChainId: '5', onChainHash: 'hash', lastReconciledOrdinal: 7, coreHosted: true, syncScoped: false,
    });
  });

  it('neither reads nor writes the subscription store when there is no row to store', async () => {
    const f = fixture(true);
    const changed = () => { throw new Error('changed'); };
    await persistJoinApprovalTransaction({ ...f.input, subscriptionRecord: null, captureSubscriptionGuard: () => changed });
    expect(f.order).toEqual(['membership:save']);
    for (const call of Object.values(f.subscriptionStore)) expect(call).not.toHaveBeenCalled();
  });
});
