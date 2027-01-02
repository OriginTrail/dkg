// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STORE_GRAPH_CATALOG_MAX_BYTES_ENV } from '../src/graph-catalog-internal-limit.js';
import { StreamingGraphInventory } from '../src/graph-inventory-materialization.js';

describe('StreamingGraphInventory', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('charges discarded rows even with no HTTP wire limit', () => {
    vi.stubEnv(STORE_GRAPH_CATALOG_MAX_BYTES_ENV, '32');
    const inventory = new StreamingGraphInventory('urn:keep');
    inventory.consume('urn:discarded:012345678901234567890');
    inventory.consume('urn:keep');
    expect(() => inventory.finish()).toThrow(expect.objectContaining({ code: 'STORE_INTERNAL_LIMIT' }));
  });

  const names = ['urn:keep:z', 'urn:other', 'urn:keep:é', 'urn:keep:a'];
  it.each([
    { prefix: undefined, graphs: names },
    { prefix: 'urn:keep:', graphs: ['urn:keep:z', 'urn:keep:é', 'urn:keep:a'] },
    { prefix: 'urn:absent:', graphs: [] },
  ])('charges exactly the names retained in wire order for prefix=$prefix', ({ prefix, graphs }) => {
    const inventory = new StreamingGraphInventory(prefix);
    for (const name of names) inventory.consume(name);
    const materializedBytes = Buffer.byteLength(JSON.stringify(graphs));
    expect(inventory.finish({ maxResponseBytes: materializedBytes })).toEqual({ graphs, materializedBytes });
    expect(() => inventory.finish({ maxResponseBytes: materializedBytes - 1 }))
      .toThrow(expect.objectContaining({ maxBytes: materializedBytes - 1 }));
  });
});
