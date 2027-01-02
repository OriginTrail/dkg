/**
 * The first pass over a joined graph starts at the subscribe, and a peer may not
 * be able to serve the graph yet. The pass after the catch-up asks it again at
 * once, not only when the pause after the first try is over.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { budgetClock, budgetedNode } from './_helpers/budgeted-join.js';

const SUBSCRIBE_AT = 1_000;
const CATCHUP_MS = 8_000;

type Node = Awaited<ReturnType<typeof budgetedNode>>;
let node: Node | undefined;
afterEach(async () => { await node?.close(); node = undefined; });

const pause = (n: Node, ms: number) => new Promise<void>((resolve) => { n.clock.setTimeout(resolve, ms); });

/** A node whose first pass over the joined graph has asked a peer that had nothing yet. */
async function askedTooEarly(): Promise<Node> {
  const n = await budgetedNode({ clock: budgetClock(0), peerIsEmpty: true });
  node = n;
  n.foundOnChain('joined', '1');
  await pause(n, SUBSCRIBE_AT);
  n.join('joined', '1', 20);
  await pause(n, CATCHUP_MS);
  await n.runtime.waitForIdle();
  expect(n.fetched.length).toBeGreaterThan(0);
  expect(n.has('joined')).toBe(0);
  return n;
}

describe('the pass after the catch-up of a joined graph', () => {
  it('asks a peer again that could not serve the graph at the subscribe', async () => {
    const n = await askedTooEarly();
    n.peerIsReady();
    const readyAt = n.clock.now();
    expect(n.catchupOver('joined')).toBe(true);
    await n.runtime.waitForIdle();
    // Without a new try this pass brings nothing, and they come a minute later.
    expect(n.has('joined')).toBe(20);
    expect(Math.max(...n.arrivals.map(({ at }) => at)) - readyAt).toBeLessThan(20_000);
  }, 60_000);

  it('retries a missed asset only once on rejoin, and leaves a busy peer its pause', async () => {
    const n = await askedTooEarly();
    const { peerId, policy } = n.peerPauses;
    const now = 1_000_000;
    policy.recordSetback('joined', peerId, 'responder-busy', now);
    expect(policy.heldOff('joined', peerId, now + 1, false)).toBe(true);
    const first = new Set(n.fetched.flatMap(({ uals }) => uals));
    const firstPass = n.fetched.length;
    n.catchupOver('joined');
    expect(policy.heldOff('joined', peerId, now + 1, false)).toBe(true);
    policy.recordServed('joined', peerId, now + 1);
    await n.runtime.waitForIdle();
    const fetches = n.fetched.length;
    const retry = n.fetched.slice(firstPass).flatMap(({ uals }) => uals);
    expect(retry.some(ual => first.has(ual))).toBe(true);
    expect(new Set(retry).size).toBe(retry.length);
    // Another subscribe may advance the scan, but must not ask for any missed asset again.
    const missed = new Set(n.fetched.flatMap(({ uals }) => uals));
    n.join('joined', '1', 20);
    await n.runtime.waitForIdle();
    n.catchupOver('joined');
    await n.runtime.waitForIdle();
    const next = n.fetched.slice(fetches).flatMap(({ uals }) => uals);
    expect(next.length).toBeGreaterThan(0);
    expect(next.filter(ual => missed.has(ual))).toEqual([]);
    expect(new Set(next).size).toBe(next.length);
  }, 60_000);
});
