import { describe, expect, it, vi } from 'vitest';
import { contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { GraphWriteGenTracker } from '@origintrail-official/dkg-storage';
import { EXACT_BATCH_FRAME_KIND as K } from '../src/sync/exact-batch-stream-contract.js';
import { duplex, fixture, run } from './fixtures/exact-batch-stream.js';

describe('a node that goes on writing while it sends', () => {
  /** Counts its writes as the node's own stores do. A signed confirmation counts for every graph, another asset for the metadata. */
  const writing = async (assets: number) => {
    const writes = new GraphWriteGenTracker(), f = await fixture(assets, 20, prefix => writes.getWriteRevision(prefix));
    return { f, write: () => { writes.recordWrite({ kind: 'all' });
      writes.recordWrite({ kind: 'graphs', graphs: [contextGraphMetaGraphUri(f.contextGraphId)] }); } };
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
    let publishEnds = 0;
    const wire = duplex(f.receiver.assetUals, frame => {
      if (frame.kind === K.DATA && frame.assetIndex === 1) publishEnds = performance.now() + 200;
      return frame;
    });
    const query = f.store.query.bind(f.store); // Until then something is written during each read.
    f.store.query = async (...input: Parameters<typeof query>) => { const result = await query(...input); if (performance.now() < publishEnds) write(); return result; };
    try {
      await run(f, wire);
      expect(performance.now()).toBeGreaterThan(publishEnds);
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
});
