import { describe, expect, it, vi } from 'vitest';
import {
  OWNER_PULL_ATTEMPTS,
  OWNER_SEARCHES_AT_ONCE,
  PrivateGraphOwnerPulls,
} from '../src/sync/private-graph-owner-pulls.js';

const OWNER = 'owner-peer';

/** Searches and pulls that end when the test says so. */
function ports() {
  const searched: string[] = [];
  const pulled: string[] = [];
  const open = new Map<string, (answer: never) => void>();
  const end = async (key: string, answer: unknown) => {
    open.get(key)!(answer as never);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    searched,
    pulled,
    search: (graph: string) => new Promise<readonly string[] | undefined>((resolve) => { searched.push(graph); open.set(`search ${graph}`, resolve); }),
    pull: (_peerIds: readonly string[], graph: string) => new Promise<boolean>((resolve) => { pulled.push(graph); open.set(`pull ${graph}`, resolve); }),
    found: (graph: string) => end(`search ${graph}`, [OWNER]),
    notFound: (graph: string) => end(`search ${graph}`, undefined),
    pullEnds: (graph: string, complete = true) => end(`pull ${graph}`, complete),
  };
}

const graphs = (count: number) => Array.from({ length: count }, (_, index) => `g${index}`);
function due(...ids: string[]): PrivateGraphOwnerPulls {
  const pulls = new PrivateGraphOwnerPulls();
  for (const id of ids) pulls.markDue(id);
  return pulls;
}

describe('pulls of private graphs from their owner', () => {
  it('search for a few owners at a time, in the order the graphs were asked for', async () => {
    const all = graphs(OWNER_SEARCHES_AT_ONCE + 3);
    const pulls = due(...all, 'late');
    const p = ports();
    const requests = all.map((graph) => pulls.request(graph, p));
    expect(p.searched).toEqual(all.slice(0, OWNER_SEARCHES_AT_ONCE));

    await p.notFound(all[2]!);
    expect(p.searched).toEqual(all.slice(0, OWNER_SEARCHES_AT_ONCE + 1));
    // Asked for while all places are taken: it comes after those that wait already.
    requests.push(pulls.request('late', p));
    for (const graph of [...all, 'late']) if (graph !== all[2]) await p.notFound(graph);
    await Promise.all(requests);
    expect(p.searched).toEqual([...all, 'late']);

    // All places are free again.
    for (const graph of all) void pulls.request(graph, p);
    expect(p.searched).toHaveLength(all.length + 1 + OWNER_SEARCHES_AT_ONCE);
  });

  it('go on with the search for other owners while they run', async () => {
    const all = graphs(OWNER_SEARCHES_AT_ONCE * 3);
    const pulls = due(...all);
    const p = ports();
    for (const graph of all) void pulls.request(graph, p);
    for (const graph of all) await p.found(graph);
    expect(p.pulled).toEqual(all);
  });

  it('are made for one graph once at a time, and not for a graph that is not due', async () => {
    const pulls = due('a');
    const p = ports();
    const first = pulls.request('a', p);
    await pulls.request('a', p);
    await pulls.request('other', p);
    await p.found('a');
    await pulls.request('a', p);
    expect([p.searched, p.pulled]).toEqual([['a'], ['a']]);
    await p.pullEnds('a');
    await first;
    expect(pulls.isDue('a')).toBe(false);
    await pulls.request('a', p);
    expect(p.searched).toEqual(['a']);
  });

  it('stay due while the owner is not reached, and end after some pulls in vain', async () => {
    const pulls = due('a');
    const pull = vi.fn(async () => false);
    for (let pass = 0; pass < 10; pass += 1) await pulls.request('a', { search: async () => undefined, pull });
    expect(pull).not.toHaveBeenCalled();
    expect(pulls.isDue('a')).toBe(true);
    for (let pass = 0; pass < 10; pass += 1) await pulls.request('a', { search: async () => [OWNER], pull });
    expect(pull).toHaveBeenCalledTimes(OWNER_PULL_ATTEMPTS);
    expect(pulls.isDue('a')).toBe(false);
  });

  it('go on with the next graph when a search or a pull throws', async () => {
    const all = graphs(OWNER_SEARCHES_AT_ONCE + 1);
    const pulls = due(...all);
    const throws = vi.fn(async (): Promise<never> => { throw new Error('store closed'); });
    await Promise.all(all.map((graph) => pulls.request(graph, { search: throws, pull: throws })));
    expect(throws).toHaveBeenCalledTimes(all.length);
    await Promise.all(all.map((graph) => pulls.request(graph, { search: async () => [OWNER], pull: throws })));
    expect(throws).toHaveBeenCalledTimes(all.length * 2);
    expect(all.every((graph) => pulls.isDue(graph))).toBe(true);
  });
});
