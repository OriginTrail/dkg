import { describe, expect, it, vi } from 'vitest';
import { heldGraphDataset } from '../src/held-graph-dataset.js';

describe('required fixed-graph presence reads', () => {
  it('propagates a failed presence read instead of treating its graphs as absent', async () => {
    const failure = new Error('store unavailable');
    const catalog = { query: vi.fn(async () => { throw failure; }), listGraphsByPrefix: vi.fn() };
    await expect(heldGraphDataset(['urn:fixed', 'urn:listed'], new Set(['urn:fixed']), catalog)).rejects.toBe(failure);
  });

  it('honors pre-abort and cancels a pending read even if the adapter has not settled', async () => {
    const controller = new AbortController(), reason = new Error('read cancelled');
    const catalog = { query: vi.fn(() => new Promise<never>(() => {})), listGraphsByPrefix: vi.fn() };
    const read = heldGraphDataset(['urn:fixed'], new Set(['urn:fixed']), catalog, controller.signal);
    const rejected = expect(read).rejects.toBe(reason);
    controller.abort(reason);
    await rejected;
    expect(catalog.query).toHaveBeenCalledTimes(1);
    await expect(heldGraphDataset(['urn:fixed'], new Set(['urn:fixed']), catalog, controller.signal)).rejects.toBe(reason);
    expect(catalog.query).toHaveBeenCalledTimes(1);
  });
});
