/**
 * How long a user waits for the published assets of a graph they subscribe to,
 * with everything the node asks the chain going through its real request budget
 * (10 a second, burst 20, of which background work has 2 a second). The node
 * has just started: other start-up reads are due, two graphs it holds already
 * get their periodic passes, and the scan of the chain comes to the joined
 * graph's registration while its first pass may run. Times are the budget's.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { budgetClock, budgetedNode } from './_helpers/budgeted-join.js';

/** Background work is held for 15 seconds after the start. */
const START_UP_DELAY = 0.5;
const SUBSCRIBE_AT = 5_500;

type Node = Awaited<ReturnType<typeof budgetedNode>>;
let node: Node | undefined;
afterEach(async () => { await node?.close(); node = undefined; });

const pause = (n: Node, ms: number) => new Promise<void>((resolve) => { n.clock.setTimeout(resolve, ms); });

/** A started node at the moment of the subscribe. */
async function started(joins: readonly string[], options: { readonly peerIsEmpty?: boolean } = {}): Promise<Node> {
  const n = await budgetedNode({ clock: budgetClock(START_UP_DELAY), ...options });
  node = n;
  n.holds('held-a', '91', 10);
  n.holds('held-b', '92', 10);
  void n.startReads(20).then(() => { joins.forEach((name, i) => n.foundOnChain(name, String(i + 1))); }, () => undefined);
  n.clock.setTimeout(() => n.sweep(), SUBSCRIBE_AT + 2_500);
  await pause(n, SUBSCRIBE_AT);
  return n;
}

/** Seconds from the subscribe until the graph's last asset was there. */
const secondsFor = (n: Node, name: string): number =>
  (Math.max(...n.arrivals.filter((arrival) => arrival.graph === name).map(({ at }) => at)) - SUBSCRIBE_AT) / 1_000;

describe('joining a graph', () => {
  it('brings 20 assets within seconds, and sends no more requests for it', async () => {
    const n = await started(['joined']);
    n.join('joined', '1', 20);
    await n.until(() => n.has('joined') === 20, 'the join');
    // It took 48 seconds in the background share alone.
    expect(secondsFor(n, 'joined')).toBeLessThan(20);
    await n.until(() => n.messages.some((m) => m.includes('timing for "held-b"')), 'the passes of the other graphs');
    await n.runtime.waitForIdle();
    // 90 requests before, all of the above included.
    expect(n.requests()).toBeLessThanOrEqual(92);
    expect(n.messages.filter((message) => message.includes('was overtaken'))).toEqual([]);
  }, 60_000);

  it('brings three graphs at once in turn, each sooner than one took before', async () => {
    const names = ['joined-a', 'joined-b', 'joined-c'];
    const n = await started(names);
    names.forEach((name, i) => n.join(name, String(i + 1), 20));
    await n.until(() => names.every((name) => n.has(name) === 20), 'the joins');
    for (const name of names) expect(secondsFor(n, name)).toBeLessThan(35);
  }, 90_000);

  it('leaves a publish beside it its requests at once', async () => {
    const n = await started(['joined']);
    n.join('joined', '1', 60);
    await n.until(() => n.has('joined') >= 10, 'the first assets');
    // As many at once as the whole burst: at most one of them waits for the next permit or two.
    expect(await n.publish(20, 0)).toBeLessThanOrEqual(200);
    await n.until(() => n.has('joined') === 60, 'the join');
  }, 90_000);

  it('does not ask on and on for a graph whose peer has nothing', async () => {
    const n = await started(['joined'], { peerIsEmpty: true });
    n.join('joined', '1', 20);
    await n.until(() => n.messages.some((m) => m.includes('timing for "held-b"')), 'the passes of the other graphs');
    await n.runtime.waitForIdle();
    await pause(n, 60_000);
    await n.runtime.waitForIdle();
    // 103 requests before.
    expect(n.requests()).toBeLessThanOrEqual(105);
    expect(n.has('joined')).toBe(0);
  }, 90_000);
});
