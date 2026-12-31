import { afterEach, describe, expect, it, vi } from 'vitest';
import { SwmChangeNotifier, type SwmChangeNotifierPorts, type SwmRemoteChange } from '../src/swm/shared-memory-change-notice.js';

const graph = '0x5555555555555555555555555555555555555555/resends';
const change = (hint: string, sourcePeerId = 'author'): SwmRemoteChange => ({
  contextGraphId: graph, subGraphName: 'notes', hint, sourcePeerId,
});
function fixture(overrides: Partial<SwmChangeNotifierPorts> = {}) {
  const sends: Array<{ hint: string; peers: readonly string[] }> = [];
  const owner = new SwmChangeNotifier({
    ownsPublicGraph: async () => true,
    followers: async () => ['a', 'b'],
    selfPeerId: () => 'owner',
    minIntervalMs: 0,
    resendDelaysMs: [100, 100],
    deliver: async (notice, peers) => {
      sends.push({ hint: notice.hint, peers: [...peers] });
      return peers.map(peerId => ({ peerId, outcome: notice.hint === 'old' ? 'timeout' : 'reached' }));
    },
    ...overrides,
  });
  return { owner, sends };
}

afterEach(() => { vi.useRealTimers(); });

describe('resend ownership per scope and follower', () => {
  it('does not revive an old resend after a newer notice has already finished', async () => {
    vi.useFakeTimers();
    const { owner, sends } = fixture();
    try {
      owner.afterRemoteChange(change('old'));
      await vi.advanceTimersByTimeAsync(0);
      owner.afterRemoteChange(change('new'));
      await vi.advanceTimersByTimeAsync(500);
      await owner.settled();
      expect(sends).toEqual([{ hint: 'old', peers: ['a', 'b'] }, { hint: 'new', peers: ['a', 'b'] }]);
    } finally { owner.stop(); await owner.settled(); }
  });

  it('retains coverage across later notices that exclude a previously covered follower', async () => {
    vi.useFakeTimers();
    const { owner, sends } = fixture();
    try {
      owner.afterRemoteChange(change('old'));
      await vi.advanceTimersByTimeAsync(0);
      owner.afterRemoteChange(change('middle', 'a')); // Covers b, not a.
      await vi.advanceTimersByTimeAsync(0);
      owner.afterRemoteChange(change('new', 'b')); // Covers a, not b.
      await vi.advanceTimersByTimeAsync(500);
      await owner.settled();
      expect(sends).toEqual([
        { hint: 'old', peers: ['a', 'b'] }, { hint: 'middle', peers: ['b'] }, { hint: 'new', peers: ['a'] },
      ]);
    } finally { owner.stop(); await owner.settled(); }
  });

  it('does not let an older delayed follower lookup reclaim newer resend ownership', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let lookups = 0;
    const { owner, sends } = fixture({ followers: async () => {
      if (++lookups === 1) await held;
      return ['a', 'b'];
    } });
    try {
      owner.afterRemoteChange(change('old'));
      await vi.advanceTimersByTimeAsync(0);
      owner.afterRemoteChange(change('new'));
      await vi.advanceTimersByTimeAsync(0);
      release();
      await vi.advanceTimersByTimeAsync(500);
      await owner.settled();
      expect(sends).toEqual([{ hint: 'new', peers: ['a', 'b'] }, { hint: 'old', peers: ['a', 'b'] }]);
    } finally { release(); owner.stop(); await owner.settled(); }
  });

  it('sends nothing after stop while follower discovery was pending', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const { owner, sends } = fixture({ followers: async () => { await held; return ['a']; } });
    try {
      owner.afterRemoteChange(change('new'));
      owner.stop();
      release();
      await owner.settled();
      expect(sends).toEqual([]);
    } finally { release(); owner.stop(); await owner.settled(); }
  });
});
