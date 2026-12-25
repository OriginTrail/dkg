import { describe, expect, it, vi } from 'vitest';
import { SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { startRecentSharedMemoryPulls } from '../src/recent-shared-memory-pull-runtime.js';
import { RECENT_SHARED_MEMORY_MAX_GRAPHS, RECENT_SHARED_MEMORY_PULL_INTERVAL_MS } from '../src/sync/recent-shared-memory-pulls.js';

const wallet = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
function fixture(ids: string[]) {
  let now = 1_000_000;
  const selected: string[] = [];
  const agent = {
    resolveOwnerPeer: async () => undefined,
    subscribedContextGraphs: new Map(ids.map(id => [id, { subscribed: true, synced: true, syncMode: 'always-on' }])),
    localAgents: new Map([[wallet, {}]]),
    isPrivateContextGraph: vi.fn(async (_id: string) => false),
    isCuratorOf: vi.fn(async (_id: string) => false),
    getCgMeta: vi.fn(async (_id: string) => ({ allowedAgents: [wallet], participantAgents: [], revokedAgents: [] })),
    canUseSharedMemoryForContextGraph: async (id: string) => { selected.push(id); return false; },
    eventBus: { on: vi.fn(), off: vi.fn() },
    log: { debug: vi.fn() },
  };
  const runtime = startRecentSharedMemoryPulls(agent, {
    now: () => now, tickMs: 3_600_000, pullsPerTick: RECENT_SHARED_MEMORY_MAX_GRAPHS,
  });
  return { agent, runtime, selected, advance: () => { now += RECENT_SHARED_MEMORY_PULL_INTERVAL_MS; } };
}

describe('safety-net membership discovery', () => {
  it('bounds concurrent reads and keeps subscription order despite completion order and a failed graph', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const f = fixture([SYSTEM_CONTEXT_GRAPHS.AGENTS, 'on-demand', 'unsubscribed', ...ids]);
    f.agent.subscribedContextGraphs.get('on-demand')!.syncMode = 'on-demand';
    f.agent.subscribedContextGraphs.get('unsubscribed')!.subscribed = false;
    const release = new Map<string, () => void>();
    let active = 0, peak = 0, held = true;
    f.agent.isPrivateContextGraph.mockImplementation(async id => {
      active++; peak = Math.max(peak, active);
      try { if (held) await new Promise<void>(resolve => release.set(id, resolve)); }
      finally { active--; }
      return false;
    });
    f.agent.getCgMeta.mockImplementation(async id => {
      if (id === 'b') throw new Error('one unavailable graph');
      return { allowedAgents: [wallet], participantAgents: [], revokedAgents: [] };
    });
    const tick = f.runtime.tick();
    try {
      await vi.waitFor(() => expect([...release.keys()]).toEqual(ids.slice(0, 4)));
      for (const id of ['d', 'c', 'b', 'a']) release.get(id)!();
      await vi.waitFor(() => expect(release.size).toBe(6));
      held = false;
      release.get('f')!(); release.get('e')!();
      await tick;
      expect(peak).toBe(4);
      expect(f.agent.isPrivateContextGraph.mock.calls.map(([id]) => id)).toEqual(ids);
      f.advance(); await f.runtime.tick();
      expect(f.selected).toEqual(['a', 'c', 'd', 'e', 'f']);
    } finally {
      held = false;
      for (const done of release.values()) done();
      await tick; await f.runtime.close();
    }
  });

  it('stops at the member ceiling without reading later subscriptions', async () => {
    const ids = Array.from({ length: RECENT_SHARED_MEMORY_MAX_GRAPHS + 9 }, (_, i) => `graph-${i}`);
    const f = fixture(ids);
    try {
      await f.runtime.tick();
      expect(f.agent.getCgMeta.mock.calls.map(([id]) => id)).toEqual(ids.slice(0, RECENT_SHARED_MEMORY_MAX_GRAPHS));
      f.advance(); await f.runtime.tick();
      expect(f.selected).toEqual(ids.slice(0, RECENT_SHARED_MEMORY_MAX_GRAPHS));
    } finally { await f.runtime.close(); }
  });

  it('drains the active batch on close and starts no further membership read or pull', async () => {
    const f = fixture(['a', 'b', 'c', 'd', 'e', 'f']);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    f.agent.isPrivateContextGraph.mockImplementation(async () => { await held; return false; });
    const tick = f.runtime.tick();
    try {
      await vi.waitFor(() => expect(f.agent.isPrivateContextGraph).toHaveBeenCalledTimes(4));
      let closed = false;
      const closing = f.runtime.close().then(() => { closed = true; });
      await Promise.resolve(); expect(closed).toBe(false);
      release(); await closing; await tick;
      expect(f.agent.isPrivateContextGraph).toHaveBeenCalledTimes(4);
      expect(f.selected).toEqual([]);
      await f.runtime.tick();
      expect(f.agent.isPrivateContextGraph).toHaveBeenCalledTimes(4);
    } finally { release(); await tick; await f.runtime.close(); }
  });
});
