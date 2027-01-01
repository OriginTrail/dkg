import { expect, it } from 'vitest';
import { orderedRelayTargets } from '../src/relay-target-order.js';

const listed = Object.freeze(['a', 'b', 'c', 'd', 'e'].map(id => ({ id, addrs: [id, id + '-alt'] })));

it('keeps existing configurations, single-slot edges and full coverage in listed order', () => {
  expect(orderedRelayTargets(listed, 3, undefined, 'edge')).toBe(listed);
  expect(orderedRelayTargets(listed, 3, 'listed', 'edge')).toBe(listed);
  expect(orderedRelayTargets(listed, 1, 'spread', 'edge')).toBe(listed);
  expect(orderedRelayTargets(listed, 5, 'spread', 'edge')).toBe(listed);
  expect(orderedRelayTargets([], 3, 'spread', 'edge')).toEqual([]);
});

it('spreads secondary dials reproducibly without losing relay identities or alternate addresses', () => {
  const secondary = new Set<string>();
  for (let n = 0; n < 40; ++n) {
    const peer = `12D3KooWedge${n}`;
    const targets = orderedRelayTargets(listed, 3, 'spread', peer);
    expect(orderedRelayTargets(listed, 3, 'spread', peer)).toEqual(targets);
    expect(targets[0]).toBe(listed[0]);
    expect(targets).toHaveLength(listed.length);
    for (const original of listed) expect(targets).toContain(original);
    secondary.add(targets[1]!.id);
  }
  expect([...secondary].sort()).toEqual(['b', 'c', 'd', 'e']);
});
