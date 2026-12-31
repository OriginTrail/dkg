import { describe, expect, it, vi } from 'vitest';
import { GraphWriteGenTracker } from '@origintrail-official/dkg-storage';
import { EXACT_BATCH_FRAME_KIND as K } from '../src/sync/exact-batch-stream-contract.js';
import { duplex, fixture, run } from './fixtures/exact-batch-stream.js';

describe.each(['every graph', 'the metadata'] as const)('a node that goes on writing to %s while it sends', target => {
  /** Counts its writes as the node's own stores do. A signed confirmation counts for every graph, another published asset for the metadata. */
  const writing = async (assets: number) => {
    const writes = new GraphWriteGenTracker(), f = await fixture(assets, 20, prefix => writes.getWriteRevision(prefix));
    const metadata = f.items[0]!.meta[0]!.graph; // Where the publisher puts it.
    return { f, write: () => writes.recordWrite(target === 'every graph' ? { kind: 'all' } : { kind: 'graphs', graphs: [metadata] }) };
  };

  it('delivers the whole batch and prepares each asset once', async () => {
    const { f, write } = await writing(6);
    // After each preparation, so while the copy waits for its turn, and after each part.
    const wire = duplex(f.receiver.assetUals, frame => { if (frame.kind === K.DATA) write(); return frame; });
    const acquire = f.exportCache.acquireEncoded.bind(f.exportCache);
    vi.spyOn(f.exportCache, 'acquireEncoded').mockImplementation(async request => { const lease = await acquire(request); write(); return lease; });
    try {
      await run(f, wire);
      expect(f.applied).toEqual(f.receiver.assetUals);
      expect(wire.sent[1]!.filter(frame => frame.kind === K.ASSET_END).map(frame => frame.assetIndex)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(wire.sent[1]!.at(-1)!.kind).toBe(K.BATCH_END);
      expect(f.exportCache.stats().exports).toBe(6);
      const { maxRows, maxBytesEstimate } = f.resources.snapshotBudget.limits();
      expect(f.resources.snapshotBudget.headroom()).toEqual({ maxRows, maxBytesEstimate }); // No copy is held any more.
    } finally { wire.abort(); await f.close(); }
  });

  it('delivers the whole batch at the end of a publish, when one write follows the other', async () => {
    const { f, write } = await writing(3);
    let sent = false, looks = 0;
    const wire = duplex(f.receiver.assetUals, frame => { if (frame.assetIndex === 1) sent = frame.kind === K.DATA; return frame; });
    const query = f.store.query.bind(f.store); // Between the content of the second asset and its end, five looks meet a write.
    f.store.query = async (...input: Parameters<typeof query>) => { const result = await query(...input); if (sent && ++looks <= 5) write(); return result; };
    try {
      await run(f, wire);
      expect(looks).toBe(6);
      expect(f.applied).toEqual(f.receiver.assetUals);
    } finally { wire.abort(); await f.close(); }
  });

  it.each([['stops being public', 'non-public'], ['cannot be asked about', 'unavailable']] as const)(
    'does not finish an asset when the graph %s meanwhile', async (_name, state) => {
      const { f, write } = await writing(3);
      const wire = duplex(f.receiver.assetUals, frame => {
        if (frame.kind === K.DATA && frame.assetIndex === 1) { write(); f.authority.mockResolvedValue(state); }
        return frame;
      });
      try {
        // Only the second one tells the other node to come back later.
        await expect(run(f, wire)).rejects.toMatchObject(state === 'unavailable'
          ? { code: 'EXACT_BATCH_PARTIAL', refusalObservation: { code: 'BUSY' } }
          : { code: 'EXACT_BATCH_PARTIAL', cause: { code: 'SYNC_EXACT_EXPORT_CHANGED' } });
        expect(wire.sent[1]!.filter(frame => frame.kind === K.ASSET_END).map(frame => frame.assetIndex)).toEqual([0]);
        expect(wire.sent[1]!.some(frame => frame.assetIndex === 2 && frame.kind !== K.REFUSE)).toBe(false);
        expect(f.applied).not.toContain(f.receiver.assetUals[1]);
      } finally { wire.abort(); await f.close(); }
    });

  it.each([['a packed copy', 2], ['rows', 3]] as const)('sends nothing when the metadata of an asset kept as %s changed right after the first look', async (form, expected) => {
    const { f, write } = await writing(1), item = f.items[0]!, wire = duplex(f.receiver.assetUals);
    const request = { contextGraphId: f.contextGraphId, assetUal: item.ual, graph: item.graph, expectedRows: item.data.length, checkGraphPublic: async () => true };
    const kept = (form === 'rows' ? await f.exportCache.acquire(request) : await f.exportCache.acquireEncoded(request))!;
    await kept.assertCurrent();
    kept.release();
    const query = f.store.query.bind(f.store);
    let looks = 0;
    f.store.query = async (...input: Parameters<typeof query>) => {
      const result = await query(...input);
      if (++looks === 1) { await f.backing.insert([{ graph: item.meta[0]!.graph, subject: item.ual, predicate: 'urn:test:new', object: '"new"' }]); write(); }
      return result;
    };
    try {
      await expect(run(f, wire)).rejects.toMatchObject({ code: 'EXACT_BATCH_PARTIAL', cause: { code: 'SYNC_EXACT_EXPORT_CHANGED' } });
      expect(looks).toBe(expected);
      // The kept copy was looked at and given up: it wasn't handed out, and no other was made.
      expect(f.exportCache.stats()).toMatchObject({ exports: 1, cacheHits: 0, encodedCacheHits: 0 });
      expect(wire.sent[1]).toEqual([]);
    } finally { wire.abort(); await f.close(); }
  });

  // The first two assets go out at once. The third one waits for an answer of the other node and is checked after that.
  it.each([['while it prepares the first asset', 0, 0], ['while it prepares the third', 2, 0], ['during the check before it sends the third', 2, 1],
    ['during the check before it ends the first', 0, 1], ['during the check before it ends the third', 2, 2]] as const)(
    'tells the other node to come back later when it stops serving the graph %s', async (_when, index, check) => {
      const { f, write } = await writing(3), wire = duplex(f.receiver.assetUals), asset = f.receiver.assetUals[index]!;
      const acquire = f.exportCache.acquireEncoded.bind(f.exportCache);
      vi.spyOn(f.exportCache, 'acquireEncoded').mockImplementation(async request => {
        const lease = await acquire(request);
        if (!lease || request.assetUal !== asset) return lease;
        let checks = 0; // The graph stays public and the asset as it was, so the check itself passes.
        const hold = () => { if (checks++ === check) f.withheld.mockReturnValue(true); };
        hold();
        return { ...lease, assertCurrent: async () => { write(); await lease.assertCurrent(); hold(); } };
      });
      try {
        await expect(run(f, wire)).rejects.toMatchObject({ refusalObservation: { code: 'BUSY' } });
        const kinds = new Set(wire.sent[1]!.filter(frame => frame.assetIndex === index && frame.kind !== K.REFUSE).map(frame => frame.kind));
        expect([...kinds]).toEqual(check === (index === 0 ? 1 : 2) ? [K.META, K.DATA] : []);
        expect(f.applied).not.toContain(asset);
        const { maxRows, maxBytesEstimate } = f.resources.snapshotBudget.limits();
        expect(f.resources.snapshotBudget.headroom()).toEqual({ maxRows, maxBytesEstimate });
      } finally { wire.abort(); await f.close(); }
    });
});
