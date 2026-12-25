import { describe, expect, it } from 'vitest';
import { orderVmRecoveryCandidates } from '../src/vm-recovery-candidate-order.js';

const candidatePeerIds = ['other-setback', 'stream-setback', 'other', 'stream', 'stream-two'];
function order(lastAttemptedPeerId?: string, preferredPeerId?: string) {
  return orderVmRecoveryCandidates({
    candidatePeerIds, lastAttemptedPeerId, preferredPeerId,
    streamPeerIds: new Set(['stream-setback', 'stream', 'stream-two']),
    hasSetback: (peerId) => peerId.endsWith('-setback'),
    isHeldOff: (peerId) => peerId === 'stream-setback',
  });
}
describe('VM recovery candidate transport tiers', () => {
  it('places stream peers without and with setbacks before other peers ordinarily', () => {
    expect(order().order).toEqual(['stream', 'stream-two', 'stream-setback', 'other-setback', 'other']);
  });
  it('tries all peers without a setback before setback peers after a setback', () => {
    const result = order('stream-setback');
    expect(result.order).toEqual(['stream', 'stream-two', 'other', 'other-setback', 'stream-setback']);
    expect([...result.heldOffPeerIds]).toEqual(['stream-setback']);
  });
  it('keeps preference inside its tier, with the rotation order behind it', () => {
    expect(order(undefined, 'stream-two').order)
      .toEqual(['stream-two', 'stream', 'stream-setback', 'other-setback', 'other']);
    expect(order('stream-setback', 'stream-setback').order)
      .toEqual(['stream', 'stream-two', 'other', 'stream-setback', 'other-setback']);
    expect(order(undefined, 'outsider').order).toEqual(order().order);
  });
  it('asks the holders of a private graph first inside each tier, in the order given', () => {
    const holderFirst = orderVmRecoveryCandidates({
      candidatePeerIds: ['first', 'second', 'curator', 'deliverer', 'tired-curator'],
      holderPeerIds: ['deliverer', 'curator', 'tired-curator', 'not-connected'],
      lastAttemptedPeerId: 'tired-curator',
      hasSetback: (peerId) => peerId.startsWith('tired-'),
      isHeldOff: (peerId) => peerId.startsWith('tired-'),
    });
    expect(holderFirst.order).toEqual(['deliverer', 'curator', 'first', 'second', 'tired-curator']);
  });
  it('sends nodes that leave a busy stream peer to different ones, and changes nothing before that', () => {
    const cores = ['busy', 'a', 'b', 'c'];
    const first = (localPeerId: string, busy: boolean) => orderVmRecoveryCandidates({ candidatePeerIds: [...cores, 'other'],
      streamPeerIds: new Set(cores), hasSetback: () => false, isHeldOff: (peerId) => busy && peerId === 'busy', localPeerId,
    }).order.filter((peerId) => !busy || peerId !== 'busy');
    const nodes = Array.from({ length: 300 }, (_, index) => `node-${index}`);
    expect(new Set(nodes.map((id) => first(id, false).join()))).toEqual(new Set(['busy,a,b,c,other']));
    const next = nodes.map((id) => first(id, true));
    expect(next.every((order) => order.at(-1) === 'other')).toBe(true);
    for (const core of ['a', 'b', 'c']) {
      const share = next.filter(([peerId]) => peerId === core).length;
      expect(share).toBeGreaterThan(70); expect(share).toBeLessThan(130);
    }
    expect(first('node-1', true)).toEqual(first('node-1', true));
  });
  it('classifies each candidate once without changing the input rotation', () => {
    const reads = new Map<string, number>();
    orderVmRecoveryCandidates({ candidatePeerIds,
      hasSetback: (peerId) => { reads.set(peerId, (reads.get(peerId) ?? 0) + 1); return false; },
      isHeldOff: () => false,
    });
    expect([...reads.values()]).toEqual([1, 1, 1, 1, 1]);
    expect(candidatePeerIds[0]).toBe('other-setback');
  });
});
