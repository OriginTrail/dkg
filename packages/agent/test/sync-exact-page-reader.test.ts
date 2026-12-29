import { StoreResponseTooLargeError } from '@origintrail-official/dkg-storage';
import { describe, expect, it, vi } from 'vitest';
import { ExactPageSessionReader, type ExactPageStoreSource } from '../src/sync/responder/exact-page-reader.js';
import type { ExactAssetExportCache, ExactAssetExportLease } from '../src/sync/responder/exact-asset-export-cache.js';
import { serializedResponderRowByteLength } from '../src/sync/responder/row-serialization.js';

const row = { s: 'urn:subject', p: 'urn:predicate', o: '"value"', g: 'urn:graph' };
function fixture(acquire: ExactAssetExportCache['acquire']) {
  const readRows = vi.fn(async () => [row]);
  const store: ExactPageStoreSource = { totalRows: 1, readRows, rememberReturnedPrefix: vi.fn(), mostRowsPerRead: async () => Infinity };
  const cache = { acquire } as ExactAssetExportCache;
  const scope = { contextGraphId: 'public-graph', assetUal: 'urn:asset', graph: row.g, expectedRows: 1, cache };
  return { store, scope, readRows };
}
function lease() {
  const release = vi.fn();
  const value: ExactAssetExportLease = { rows: [row], identity: 'verified-identity', assertCurrent: vi.fn(async () => {}), release };
  return { value, release };
}
const request = { offset: 0, limit: 64, maxBytes: 4096 };

describe('exact page reader response ownership', () => {
  it('returns the lease explicitly and retains its charge until the response releases it', async () => {
    const first = lease(), f = fixture(vi.fn(async () => first.value));
    const page = await new ExactPageSessionReader(f.store, f.scope).read(request);
    expect(page.rows).toEqual([row]); expect(page.responseLease).toBe(first.value);
    expect(first.release).not.toHaveBeenCalled(); expect(f.readRows).not.toHaveBeenCalled();
    await page.responseLease!.assertCurrent(); page.responseLease!.release();
    expect(first.release).toHaveBeenCalledOnce();
  });

  it('releases an initial export lease when its first row exceeds the wire byte budget', async () => {
    const first = lease(), f = fixture(vi.fn(async () => first.value));
    const reader = new ExactPageSessionReader(f.store, f.scope);
    await expect(reader.read({ ...request, maxBytes: serializedResponderRowByteLength(row) - 1 })).rejects.toMatchObject({ reason: 'snapshot_bytes' });
    expect(first.release).toHaveBeenCalledOnce(); expect(f.readRows).not.toHaveBeenCalled();
  });

  it('releases an initial export lease when serializing an invalid row throws before adoption', async () => {
    const first = lease();
    const f = fixture(vi.fn(async () => ({ ...first.value, rows: [{ ...row, p: 'invalid predicate>' }] })));
    await expect(new ExactPageSessionReader(f.store, f.scope).read(request)).rejects.toThrow();
    expect(first.release).toHaveBeenCalledOnce(); expect(f.readRows).not.toHaveBeenCalled();
  });

  it.each([false, true])('requires a fresh verified export during unstable recovery with scope=%s', async hasScope => {
    const acquire = vi.fn(async () => null), f = fixture(acquire);
    const reader = new ExactPageSessionReader(f.store, hasScope ? f.scope : undefined, true);
    await expect(reader.read(request)).rejects.toMatchObject({ code: 'SYNC_EXACT_EXPORT_UNAVAILABLE' });
    await expect(reader.read({ ...request, offset: 1 })).rejects.toMatchObject({ code: 'SYNC_EXACT_EXPORT_UNAVAILABLE' });
    expect(f.readRows).not.toHaveBeenCalled(); expect(acquire).toHaveBeenCalledTimes(hasScope ? 1 : 0);
  });

  it('keeps a failed shared selection failed rather than selecting another reader on retry', async () => {
    const acquire = vi.fn(async () => { throw new Error('identity changed'); }), f = fixture(acquire);
    const reader = new ExactPageSessionReader(f.store, f.scope);
    await expect(reader.read(request)).rejects.toThrow('identity changed');
    await expect(reader.read(request)).rejects.toThrow('identity changed');
    expect(acquire).toHaveBeenCalledOnce(); expect(f.readRows).not.toHaveBeenCalled();
  });
});

describe('exact page reader store reads', () => {
  /** An answer holds at most `mostBytes`, and one read stays within its part: `parts` are the ends of them. */
  function sorted(lengths: readonly number[], { mostBytes = Infinity, parts = [lengths.length], smallReads = Infinity } = {}) {
    const rows = lengths.map((length, index) => ({ ...row, s: `urn:subject:${index}`, o: `"${'x'.repeat(length)}"` }));
    const asked: string[] = [];
    const reader = new ExactPageSessionReader({ totalRows: rows.length, rememberReturnedPrefix: vi.fn(),
      mostRowsPerRead: async offset => Math.min(smallReads, parts.find(end => end > offset)! - offset),
      readRows: async (offset, limit) => {
        asked.push(`${limit} from ${offset}`);
        const answer = rows.slice(offset, offset + limit);
        if (answer.reduce((bytes, one) => bytes + serializedResponderRowByteLength(one) + 1, 0) > mostBytes) throw new StoreResponseTooLargeError(1, 2);
        return answer;
      } });
    return async (limit: number, maxBytes = 4 * 1024 * 1024) => {
      const read = [];
      while (read.length < rows.length) read.push(...(await reader.read({ offset: read.length, limit, maxBytes })).rows);
      expect(read).toEqual(rows);
      return asked;
    };
  }
  const rowsOf = (count: number, length: number): number[] => Array(count).fill(length);

  it('asks for a whole page at once', async () => {
    expect(await sorted(rowsOf(20_000, 1))(8_192)).toEqual(['8192 from 0', '8192 from 8192', '3616 from 16384']);
  });

  it('hands the signal of the request on, and lets an answer be twice as large as the page, up to eight megabytes', async () => {
    const { signal } = new AbortController();
    const mostRowsPerRead = vi.fn(async () => 1);
    const readRows = vi.fn(async () => [row]);
    const reader = new ExactPageSessionReader({ totalRows: 1, readRows, mostRowsPerRead, rememberReturnedPrefix: vi.fn() });
    await reader.read({ offset: 0, limit: 1, maxBytes: 4_096, signal });
    expect(mostRowsPerRead).toHaveBeenCalledWith(0, signal);
    expect(readRows).toHaveBeenCalledWith(0, 1, 8_192, signal);
    // A compressed page holds up to 16 MB.
    await reader.read({ offset: 0, limit: 1, maxBytes: 16 * 1024 * 1024, signal });
    expect(readRows).toHaveBeenLastCalledWith(0, 1, 8 * 1024 * 1024, signal);
  });

  it('asks for no more than one read may have, and goes on until the page is full', async () => {
    expect(await sorted(rowsOf(200, 1), { smallReads: 64 })(150)).toEqual(['64 from 0', '64 from 64', '22 from 128', '50 from 150']);
    expect(await sorted(rowsOf(300, 1), { parts: [100, 200, 300] })(250)).toEqual(['100 from 0', '100 from 100', '50 from 200', '50 from 250']);
  });

  it('asks for half as many rows when they are too long, also for the pages after that', async () => {
    // Four rows are a page of 4 MB, and the answer of the store may be 8 MB.
    expect(await sorted(rowsOf(16, 1_000_000), { mostBytes: 8 * 1024 * 1024 })(512)).toEqual([
      '16 from 0', '8 from 0', '8 from 4', '8 from 8', '4 from 12',
    ]);
    // A store may need almost twice as many bytes for a row as the page does. An answer then never fills the page, and is still as large as it may be.
    expect(await sorted(rowsOf(14, 900_000), { mostBytes: 4_600_000 })(512)).toEqual([
      '14 from 0', '7 from 0', '3 from 0', '3 from 3', '3 from 4', '3 from 7', '3 from 8', '3 from 11', '2 from 12',
    ]);
  });

  it('gives up on one row that is too long by itself, and on any other error at once', async () => {
    for (const [error, expected] of [[new StoreResponseTooLargeError(1, 2), [4, 2, 1]], [new Error('the store is gone'), [4]]] as const) {
      const readRows = vi.fn().mockRejectedValue(error);
      const reader = new ExactPageSessionReader({ totalRows: 4, readRows, mostRowsPerRead: async () => 4, rememberReturnedPrefix: vi.fn() });
      await expect(reader.read({ offset: 0, limit: 4, maxBytes: 4_096 })).rejects.toBe(error);
      expect(readRows.mock.calls.map(([, limit]) => limit)).toEqual(expected);
    }
  });

  it('asks for more rows again when the long ones are over', async () => {
    const asked = await sorted([...rowsOf(25, 400_000), ...rowsOf(8_000, 100)], { mostBytes: 8 * 1024 * 1024 })(8_192);
    expect(asked).toEqual(['8025 from 0', '4012 from 0', '2006 from 0', '1003 from 0', '501 from 0', '250 from 0', '125 from 0',
      '62 from 0', '31 from 0', '15 from 0', '15 from 10', '15 from 20', '30 from 35', '60 from 65', '120 from 125', '240 from 245',
      '480 from 485', '960 from 965', '1920 from 1925', '3840 from 3845', '340 from 7685']);
  });

  it('never asks for more rows than one read may have, however short they are', async () => {
    const asked = await sorted([...rowsOf(8, 1_000_000), ...rowsOf(300, 1)], { mostBytes: 8 * 1024 * 1024, smallReads: 64 })(512);
    expect(Math.max(...asked.map(one => parseInt(one, 10)))).toBe(64);
    expect(asked.at(-2)).toMatch(/^64 from /);
  });
});
