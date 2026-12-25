import { describe, expect, it, vi } from 'vitest';
import {
  OWNER_PULL_ATTEMPTS,
  OWNER_PULLS_AT_ONCE,
  PrivateGraphOwnerPulls,
  type OwnerPullOutcome,
} from '../src/sync/private-graph-owner-pulls.js';

/** Attempts that end when the test says so. */
function attempts() {
  const started: string[] = [];
  const open = new Map<string, (outcome: OwnerPullOutcome) => void>();
  return {
    started,
    attempt: (graph: string) => new Promise<OwnerPullOutcome>((resolve) => { started.push(graph); open.set(graph, resolve); }),
    end: async (graph: string, outcome: OwnerPullOutcome = 'complete') => {
      open.get(graph)!(outcome);
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function due(...graphs: string[]): PrivateGraphOwnerPulls {
  const pulls = new PrivateGraphOwnerPulls();
  for (const graph of graphs) pulls.markDue(graph);
  return pulls;
}

describe('pulls of private graphs from their owner', () => {
  it('are made for a few graphs at a time, in the order they were asked for', async () => {
    const graphs = Array.from({ length: OWNER_PULLS_AT_ONCE + 3 }, (_, index) => `g${index}`);
    const pulls = due(...graphs);
    const { started, attempt, end } = attempts();
    const requests = graphs.map((graph) => pulls.request(graph, attempt));
    expect(started).toEqual(graphs.slice(0, OWNER_PULLS_AT_ONCE));

    await end(graphs[2]!);
    expect(started).toEqual(graphs.slice(0, OWNER_PULLS_AT_ONCE + 1));
    // Asked for while all slots are taken: it comes after those that wait already.
    pulls.markDue('late');
    void pulls.request('late', attempt);
    for (const graph of [...graphs, 'late']) if (graph !== graphs[2]) await end(graph);
    await Promise.all(requests);
    expect(started).toEqual([...graphs, 'late']);
  });

  it('are made for one graph once at a time, and not for a graph that is not due', async () => {
    const pulls = due('a');
    const { started, attempt, end } = attempts();
    const first = pulls.request('a', attempt);
    await pulls.request('a', attempt);
    await pulls.request('other', attempt);
    expect(started).toEqual(['a']);
    await end('a');
    await first;
    expect(pulls.isDue('a')).toBe(false);
    await pulls.request('a', attempt);
    expect(started).toEqual(['a']);
  });

  it('stay due while the owner is not reached, and end after some pulls in vain', async () => {
    const pulls = due('a');
    for (let pass = 0; pass < 10; pass += 1) await pulls.request('a', async () => 'unreached');
    expect(pulls.isDue('a')).toBe(true);
    const inVain = vi.fn(async (): Promise<OwnerPullOutcome> => 'in-vain');
    for (let pass = 0; pass < 10; pass += 1) await pulls.request('a', inVain);
    expect(inVain).toHaveBeenCalledTimes(OWNER_PULL_ATTEMPTS);
    expect(pulls.isDue('a')).toBe(false);
  });

  it('go on with the next graph when one of them throws', async () => {
    const graphs = Array.from({ length: OWNER_PULLS_AT_ONCE + 1 }, (_, index) => `g${index}`);
    const pulls = due(...graphs);
    const attempt = vi.fn(async (): Promise<OwnerPullOutcome> => { throw new Error('store closed'); });
    await Promise.all(graphs.map((graph) => pulls.request(graph, attempt)));
    expect(attempt).toHaveBeenCalledTimes(graphs.length);
    expect(graphs.every((graph) => pulls.isDue(graph))).toBe(true);
  });
});
