import { CALLER_ADDRESS, projectedMeta } from './support/listing-join-fixture.js';
import { ListingJoinState } from '../src/internal/context-graph-authority/listing-join-state.js';
import { describe, expect, it, vi } from 'vitest';
import { OxigraphStore, StorePriorityScheduler } from '@origintrail-official/dkg-storage';

describe('listing join rotation', () => {
  it('rotates admission past two slow waves while preserving visible order and completed annotations', async () => {
    vi.useFakeTimers();
    const rows = ['a', 'b', 'c', 'd', 'fast'].map(id => ({ id, callerInvolved: false }));
    const approvals = new Map(rows.map(row => [row.id, CALLER_ADDRESS]));
    let active = 0, peak = 0;
    const owner = {
      readRequesterJoinRequestState: async (id: string) => {
        peak = Math.max(peak, ++active);
        if (id !== 'fast') await new Promise(resolve => setTimeout(resolve, 110));
        active--;
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async (id: string) => projectedMeta(id),
    };
    const listing = new ListingJoinState(2, { ...owner, getApprovedAgent: id => approvals.get(id) });
    try {
      for (let pass = 0; pass < 3; pass++) {
        const read = listing.enrich(rows, CALLER_ADDRESS, 100);
        await vi.advanceTimersByTimeAsync(100);
        const { annotated, complete } = await read;
        expect(complete).toBe(false);
        expect(annotated.map(row => row.id)).toEqual(rows.map(row => row.id));
        expect(annotated.filter(row => row.joinState).map(row => row.id)).toEqual(pass === 2 ? ['fast'] : []);
        expect(active).toBe(2);
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(peak).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it('rotates past a perpetually slow first lookup when the final wave started but timed out', async () => {
    vi.useFakeTimers();
    const rows = ['a', 'b', 'c'].map(id => ({ id, callerInvolved: false }));
    const starts: string[] = [];
    const listing = new ListingJoinState(2, {
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        await new Promise(resolve => setTimeout(resolve, id === 'a' ? 300 : id === 'b' ? 150 : 120));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    try {
      for (const first of ['a', 'c']) {
        starts.length = 0;
        const read = listing.enrich(rows, CALLER_ADDRESS, 200);
        await vi.advanceTimersByTimeAsync(200);
        const result = await read;
        expect(starts[0]).toBe(first);
        expect(result.annotated.map(row => row.id)).toEqual(['a', 'b', 'c']);
        expect(!!result.annotated[2]!.joinState).toBe(first === 'c');
        expect(result.complete).toBe(false);
        await vi.advanceTimersByTimeAsync(250);
      }
    } finally { vi.useRealTimers(); }
  });

  it('gives a late queued approval its next full turn', async () => {
    vi.useFakeTimers();
    const starts: string[] = [];
    const listing = new ListingJoinState(1, {
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        await new Promise(resolve => setTimeout(resolve, id === 'a' ? 80 : 190));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    const rows = ['a', 'b'].map(id => ({ id, callerInvolved: false }));
    try {
      for (let pass = 0; pass < 3; pass++) {
        const pending = listing.enrich(rows, CALLER_ADDRESS, 200);
        await vi.advanceTimersByTimeAsync(200);
        const { annotated } = await pending;
        expect(annotated.map(row => row.id)).toEqual(['a', 'b']);
        expect(annotated[1]!.joinState).toBe(pass === 2 ? 'approved-metadata-pending' : undefined);
        await vi.advanceTimersByTimeAsync(40);
      }
      expect(starts).toEqual(['a', 'b', 'b', 'b', 'a']);
      await vi.runAllTimersAsync();
    } finally { vi.useRealTimers(); }
  });

  it('rotates beyond a repeatedly delayed first admission under continuous polling', async () => {
    vi.useFakeTimers();
    const rows = ['a', 'b', 'c'].map(id => ({ id, callerInvolved: false }));
    const starts: string[] = [];
    const listing = new ListingJoinState(1, {
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        await new Promise(resolve => setTimeout(resolve, id === 'a' ? 110 : id === 'b' ? 200 : 1));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    try {
      let approved = false;
      for (let i = 0; i < 6; i++) {
        const pending = listing.enrich(rows, CALLER_ADDRESS, 100);
        await vi.advanceTimersByTimeAsync(100);
        const { annotated } = await pending;
        expect(annotated.map(row => row.id)).toEqual(['a', 'b', 'c']);
        if (annotated[2]!.joinState === 'approved-metadata-pending') { approved = true; break; }
      }
      expect(approved).toBe(true);
      expect(starts.slice(0, 4)).toEqual(['a', 'b', 'b', 'c']);
      await vi.runAllTimersAsync();
    } finally { vi.useRealTimers(); }
  });

  it('advances only after store admission when the listing has more slots than the store', async () => {
    vi.useFakeTimers();
    const slots = new StorePriorityScheduler({ maxConcurrent: 1, ackReservedSlots: 0,
      normalReservedSlots: 0, healthReservedSlots: 0, backgroundReservedSlots: 0 });
    const store = Object.assign(new OxigraphStore(), {
      withQueryReadAdmission: <T>(work: () => Promise<T>, options?: { signal?: AbortSignal }) =>
        slots.run('normal', 'query', work, options?.signal),
    });
    const rows = ['slow', 'fast'].map(id => ({ id, callerInvolved: false }));
    const starts: string[] = [];
    const listing = new ListingJoinState(2, {
      store, getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        if (id === 'slow') await new Promise(resolve => setTimeout(resolve, 110));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    const run = () => listing.enrich(rows, CALLER_ADDRESS, 100, 'same');
    try {
      const first = run();
      await vi.advanceTimersByTimeAsync(110);
      expect((await first).complete).toBe(false);
      expect(starts).toEqual(['slow']);
      const retry = run();
      await vi.advanceTimersByTimeAsync(110);
      const { annotated } = await retry;
      expect(annotated.map(row => row.id)).toEqual(['slow', 'fast']);
      expect(annotated[1]!.joinState).toBe('approved-metadata-pending');
    } finally { vi.useRealTimers(); await store.close(); }
  });

  it('checks elapsed time across synchronous reads without waiting for an abort timer', async () => {
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const rows = Array.from({ length: 6 }, (_, index) => ({ id: String(index), callerInvolved: false }));
    const metadata = vi.fn(async (id: string) => projectedMeta(id));
    const requester = vi.fn(async () => {
      elapsed += 40;
      return { status: 'approved', requestGeneration: '1' };
    });
    const listing = new ListingJoinState(1, { getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: requester, getOwnCgMetaFacts: metadata });
    try {
      const { annotated, complete } = await listing.enrich(rows, CALLER_ADDRESS, 100);
      expect(complete).toBe(false);
      expect(requester).toHaveBeenCalledTimes(3);
      expect(metadata).toHaveBeenCalledTimes(2);
      expect(annotated.filter(row => row.joinState).map(row => row.id)).toEqual(['0', '1']);
    } finally { clock.mockRestore(); }
  });

  it('rotates a mixed-duration schedule before C can repeatedly miss the same deadline', async () => {
    vi.useFakeTimers();
    const times = new Map([['a', 150], ['b', 60], ['c', 55], ['d', 20]]);
    const rows = [...times.keys()].map(id => ({ id, callerInvolved: false }));
    const listing = new ListingJoinState(2, {
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        await new Promise(resolve => setTimeout(resolve, times.get(id)));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    try {
      for (let pass = 0; pass < 4; pass++) {
        const read = listing.enrich(rows, CALLER_ADDRESS, 100, 'filter');
        await vi.advanceTimersByTimeAsync(100);
        const { annotated } = await read;
        expect(annotated.map(row => row.id)).toEqual([...times.keys()]);
        expect(annotated[2]!.joinState).toBe(pass % 2 ? 'approved-metadata-pending' : undefined);
        await vi.advanceTimersByTimeAsync(180);
      }
    } finally { vi.useRealTimers(); }
  });

  it('keeps the newer cursor when an earlier listing finishes late', async () => {
    vi.useFakeTimers();
    const starts: string[] = [];
    const listing = new ListingJoinState(2, {
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        await new Promise(resolve => setTimeout(resolve, id === 'a' ? 180 : 80));
        return null;
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    const run = (ids: string[], ms: number) => listing.enrich(ids.map(id => ({ id, callerInvolved: false })),
      CALLER_ADDRESS, ms, 'same-filter');
    try {
      const first = run(['a'], 200);
      await vi.advanceTimersByTimeAsync(0);
      const second = run(['b', 'c'], 50);
      await vi.advanceTimersByTimeAsync(200);
      expect((await first).complete).toBe(true);
      expect((await second).complete).toBe(false);
      starts.length = 0;
      const retry = run(['a', 'b', 'c'], 200);
      await vi.advanceTimersByTimeAsync(300);
      await retry;
      expect(starts[0]).toBe('c');
    } finally { vi.useRealTimers(); }
  });
});
