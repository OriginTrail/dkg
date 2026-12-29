/** The agent's own copy of its config, and the graphs that it syncs (#2063). What recovery makes of a change is in durable-held-production.test.ts. */
import { expect, it } from 'vitest';
import { AgentConfigOwner, type SyncScopeChange } from '../src/agent-config-owner.js';
import type { ResolvedDKGAgentConfig } from '../src/dkg-agent-types.js';

/** The changes that a follower of the scope is told of, each with those of its graphs that the scope had by then. */
const toldBy = (owner: AgentConfigOwner) => {
  const told: Array<SyncScopeChange & { has: string[] }> = [];
  owner.syncScope.follow((change) => {
    told.push({ ...change, has: [...change.joined, ...change.left].filter(owner.syncScope.has) });
  });
  return told;
};
const scopeChange = (joined: string[], left: string[]) => ({ joined, left, has: joined });

it('changes the sync scope in its own copy of the config, not in the config that it was given', () => {
  const given = { name: 'node', syncContextGraphs: ['configured', 'twice', 'twice'] } as unknown as ResolvedDKGAgentConfig;
  const owner = new AgentConfigOwner(given);
  const { view } = owner;
  expect(view.syncContextGraphs).toEqual(['configured', 'twice']);
  const read = view.syncContextGraphs;
  owner.replaceSyncContextGraphs(['joined']);
  expect(given.syncContextGraphs).toEqual(['configured', 'twice', 'twice']);
  // Whoever holds the view sees every change, and a list that was read from it stays as it was.
  expect(view).toEqual({ name: 'node', syncContextGraphs: ['joined'] });
  owner.addSyncContextGraph('later');
  owner.removeSyncContextGraph('joined');
  expect(view.syncContextGraphs).toEqual(['later']);
  expect(read).toEqual(['configured', 'twice']);
});

it('adds and removes a single graph, and tells of it only when that changed something', () => {
  const owner = new AgentConfigOwner({ name: 'node' } as unknown as ResolvedDKGAgentConfig);
  const told = toldBy(owner);
  const change = (edit: () => boolean) => ({ changed: edit(), scope: owner.view.syncContextGraphs, told: told.splice(0) });
  expect(owner.view.syncContextGraphs).toEqual([]);
  expect(change(() => owner.addSyncContextGraph('a'))).toEqual({ changed: true, scope: ['a'], told: [scopeChange(['a'], [])] });
  expect(change(() => owner.addSyncContextGraph('b'))).toEqual({ changed: true, scope: ['a', 'b'], told: [scopeChange(['b'], [])] });
  expect(change(() => owner.addSyncContextGraph('a'))).toEqual({ changed: false, scope: ['a', 'b'], told: [] });
  expect(change(() => owner.removeSyncContextGraph('a'))).toEqual({ changed: true, scope: ['b'], told: [scopeChange([], ['a'])] });
  expect(change(() => owner.removeSyncContextGraph('a'))).toEqual({ changed: false, scope: ['b'], told: [] });
});

it('replaces the graphs in the order given, and tells only of the difference, all at once', () => {
  const owner = new AgentConfigOwner({ name: 'node', syncContextGraphs: ['leaves', 'stays'] } as unknown as ResolvedDKGAgentConfig);
  const told = toldBy(owner);
  const given = new Set(['one', 'stays']);
  owner.replaceSyncContextGraphs(given);
  // It keeps its own copy, whatever becomes of the set it was given.
  given.add('later');
  given.delete('stays');
  expect(owner.view.syncContextGraphs).toEqual(['one', 'stays']);
  expect(owner.syncScope.has('later')).toBe(false);
  expect(told.splice(0)).toEqual([scopeChange(['one'], ['leaves'])]);
  // The same graphs in another order change the list, not what is synced.
  owner.replaceSyncContextGraphs(['stays', 'one']);
  expect(owner.view.syncContextGraphs).toEqual(['stays', 'one']);
  expect(told).toEqual([]);

  // Any iterable will do, and is read once: a list that names a graph twice, or an iterator.
  for (const graphs of [['stays', 'two', 'stays'], new Set(['stays', 'two']).values()]) {
    owner.replaceSyncContextGraphs(['one', 'stays']);
    told.length = 0;
    owner.replaceSyncContextGraphs(graphs);
    expect(owner.view.syncContextGraphs).toEqual(['stays', 'two']);
    expect(told).toEqual([scopeChange(['two'], ['one'])]);
  }
});
