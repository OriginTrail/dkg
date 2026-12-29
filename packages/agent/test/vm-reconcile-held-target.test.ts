/**
 * Which changes of a graph's row and binding a VM reconcile pass goes on with,
 * and how its progress is saved in a row that is stored again meanwhile. The
 * binding registry and the lines of stored rows are the agent's own.
 */
import { describe, expect, it, vi } from 'vitest';
import { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import { continueContextGraphSubscriptionLine } from '../src/context-graph-subscription-policy.js';
import type { ContextGraphSub } from '../src/dkg-agent-types.js';
import { saveVmReconcileProgress, vmExchangePremises, vmReconcileSubscriptionTargetHolds } from '../src/internal/vm-reconcile-held-target.js';

const GRAPH = 'joined-graph';
const NAME_HASH = `0x${'ab'.repeat(32)}`;

function graph(row: ContextGraphSub, reverseCandidate?: string) {
  const bindings = new ContextGraphBindingState();
  if (reverseCandidate !== undefined) bindings.bindReverseCandidate(GRAPH, row, reverseCandidate, NAME_HASH);
  let current: ContextGraphSub | undefined = row;
  const target = { ...bindings.currentBindingFor(GRAPH, row)!, bindingGeneration: bindings.capture(GRAPH), sub: row };
  return {
    bindings,
    holds: () => vmReconcileSubscriptionTargetHolds(bindings, GRAPH, current, target),
    confirmed: () => bindings.targetConfirmed(GRAPH, current, target),
    /** Store the row again, as the same subscription's. */
    store(changed: Partial<ContextGraphSub>): void {
      const next = { ...current!, ...changed };
      continueContextGraphSubscriptionLine(current!, next);
      current = next;
    },
    /** The scan of the chain stores the id it read there. */
    confirm(onChainId: string, onChainHash = NAME_HASH): void {
      const next = { ...current!, onChainHash };
      const transition = bindings.prepareAuthoritative(GRAPH, next, onChainId, 'confirmation');
      next.onChainId = onChainId;
      bindings.commitAuthority(GRAPH, transition);
      continueContextGraphSubscriptionLine(current!, next);
      current = next;
    },
    replace(next: ContextGraphSub | undefined): void { current = next; },
  };
}
const joined = (extra: Partial<ContextGraphSub> = {}): ContextGraphSub =>
  ({ subscribed: true, synced: false, syncMode: 'always-on', ...extra });

describe('a pass goes on', () => {
  it.each<[string, Partial<ContextGraphSub>]>([
    ['the name of the graph', { name: 'Joined graph', sharedMemorySynced: false, metaSynced: false }],
    ['its confirmed metadata', { metaSynced: true, pendingMeta: false }],
    ['the end of a catch-up', { synced: true, sharedMemorySynced: true }],
    ['the progress of an earlier pass', { lastReconciledOrdinal: 4 }],
  ])('when the row is stored again with %s', (_what, changed) => {
    const g = graph(joined({ onChainId: '3' }));
    g.store(changed);
    expect(g.holds()).toBe(true);
  });

  it('when the chain confirms the id that the pass resolved by the name', () => {
    const g = graph(joined(), '3');
    expect(g.holds()).toBe(true);
    expect(g.confirmed()).toBe(false);
    g.confirm('3');
    expect(g.confirmed()).toBe(true);
    expect(g.holds()).toBe(true);
    g.store({ name: 'Joined graph', synced: true });
    expect(g.holds()).toBe(true);
  });
});

describe('a pass whose own exchange confirmed the id', () => {
  it('goes on when that is stored in the row it holds, and when the row is stored again', () => {
    const row = joined();
    const g = graph(row, '3');
    const transition = g.bindings.prepareAuthoritative(GRAPH, row, '3', 'confirmation');
    row.onChainId = '3';
    g.bindings.commitAuthority(GRAPH, transition);
    expect(g.holds()).toBe(true);
    g.store({ synced: true });
    expect(g.holds()).toBe(true);
    g.store({ onChainHash: NAME_HASH });
    expect(g.holds()).toBe(true);
  });
});

describe('what an exchange began with', () => {
  it('no longer holds once metadata or the id is confirmed, and holds with other bookkeeping', () => {
    let row: ContextGraphSub | undefined = joined();
    const g = graph(row, '3');
    const store = (changed: Partial<ContextGraphSub>) => {
      const next = { ...row!, ...changed };
      continueContextGraphSubscriptionLine(row!, next);
      row = next;
    };
    const holds = vmExchangePremises(g.bindings, GRAPH, () => row);
    expect(holds()).toBe(true);
    store({ name: 'Joined graph', synced: true });
    expect(holds()).toBe(true);
    store({ metaSynced: true });
    expect(holds()).toBe(false);
    const next = vmExchangePremises(g.bindings, GRAPH, () => row);
    expect(next()).toBe(true);
    g.confirm('3');
    expect(next()).toBe(false);
  });
});

describe('a pass ends', () => {
  it.each<[string, Partial<ContextGraphSub>]>([
    ['an unsubscribe', { subscribed: false }],
    ['a changed lifetime', { syncMode: 'on-demand' }],
    ['a hosting obligation', { coreHosted: true }],
    ['other members', { participantAgents: ['0x0000000000000000000000000000000000000001'] }],
    ['another on-chain id', { onChainId: '4' }],
    ['another name hash', { onChainHash: `0x${'cd'.repeat(32)}` }],
    ['metadata that is awaited again', { pendingMeta: true }],
    ['metadata that is no longer confirmed', { metaSynced: false }],
    ['a field that did not exist when this was written', { addedLater: true } as Partial<ContextGraphSub>],
  ])('on %s', (_what, changed) => {
    const g = graph(joined({ onChainId: '3', onChainHash: NAME_HASH, metaSynced: true }));
    g.store(changed);
    expect(g.holds()).toBe(false);
  });

  it('when the graph was left, also when it was joined again with the same row', () => {
    const g = graph(joined({ onChainId: '3' }));
    g.replace(undefined);
    expect(g.holds()).toBe(false);
    g.replace(joined({ onChainId: '3' }));
    expect(g.holds()).toBe(false);
  });

  it('when the chain names another id, or another name hash, than the pass resolved', () => {
    const other = graph(joined(), '3');
    other.confirm('4');
    expect(other.holds()).toBe(false);
    const renamed = graph(joined(), '3');
    renamed.confirm('3', `0x${'cd'.repeat(32)}`);
    expect(renamed.holds()).toBe(false);
  });

  it('when the binding changed again after its confirmation', () => {
    const g = graph(joined(), '3');
    g.confirm('3');
    g.confirm('4');
    g.confirm('3');
    expect(g.confirmed()).toBe(false);
    expect(g.holds()).toBe(false);
  });

  it('when the graph was deleted and its id confirmed anew', () => {
    const g = graph(joined(), '3');
    g.bindings.delete(GRAPH);
    g.replace(joined());
    g.confirm('3');
    expect(g.holds()).toBe(false);
  });
});

describe('the progress of a pass', () => {
  const setup = (first: ContextGraphSub) => {
    const state = { row: first as ContextGraphSub | undefined, holds: true };
    return { state, input: { watermark: 5, row: () => state.row, holds: () => state.holds } };
  };

  it('is saved on the row that is stored now, when that changed during the save', async () => {
    const renamed = joined({ name: 'Joined graph' });
    const { state, input } = setup(joined());
    const save = vi.fn(async (_row: ContextGraphSub, isCurrent: () => boolean) => {
      if (save.mock.calls.length === 1) state.row = renamed;
      if (!isCurrent()) throw new Error('changed before it was saved');
    });
    expect(await saveVmReconcileProgress({ ...input, save })).toBe(true);
    expect(save.mock.calls.map(([row]) => row)).toEqual([
      joined({ lastReconciledOrdinal: 5 }), joined({ name: 'Joined graph', lastReconciledOrdinal: 5 }),
    ]);
    expect(renamed.lastReconciledOrdinal).toBe(5);
  });

  it('is saved again when the row changed just after the save', async () => {
    const renamed = joined({ name: 'Joined graph' });
    const { state, input } = setup(joined());
    const save = vi.fn(async () => { state.row = renamed; });
    expect(await saveVmReconcileProgress({ ...input, save })).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(renamed.lastReconciledOrdinal).toBe(5);
  });

  it('is not noted when the pass no longer holds, and a failed save is passed on', async () => {
    const row = joined();
    const { state, input } = setup(row);
    const ends = vi.fn(async () => { state.holds = false; });
    expect(await saveVmReconcileProgress({ ...input, save: ends })).toBe(false);
    expect(ends).toHaveBeenCalledTimes(1);

    state.holds = true;
    const failure = new Error('disk full');
    await expect(saveVmReconcileProgress({ ...input, save: async () => { throw failure; } })).rejects.toBe(failure);
    expect(row.lastReconciledOrdinal).toBeUndefined();

    state.row = undefined;
    expect(await saveVmReconcileProgress({ ...input, save: ends })).toBe(false);
    expect(ends).toHaveBeenCalledTimes(1);
  });
});
