import { afterEach, expect, it, vi } from 'vitest';
import { Logger, type LogRecord } from '@origintrail-official/dkg-core';
import { OxigraphWorkerStore, STORE_GRAPH_CATALOG_LIMIT_NAME, STORE_GRAPH_CATALOG_MAX_BYTES_ENV } from '../src/index.js';
import { captureMetrics, named } from './graph-catalog-metric-capture.js';
import { q } from './graph-set-index-store-harness.js';

afterEach(() => vi.unstubAllEnvs());

// First refusal in this isolated file, before the hourly warning is throttled.
it('counts one live worker catalog refusal once at operation rejection', async () => {
    vi.stubEnv(STORE_GRAPH_CATALOG_MAX_BYTES_ENV, '10');
    const store = new OxigraphWorkerStore();
    const records: LogRecord[] = [];
    Logger.setSink(record => { records.push(record); });
    try {
      await store.insert([q(`did:dkg:context-graph:too-large/a`)]);
      const recorded = await captureMetrics(async () => {
        await expect(store.listGraphs()).rejects.toMatchObject({ code: 'STORE_INTERNAL_LIMIT' });
      });
      expect(named(recorded, 'dkg.query.internal_limit_total')).toEqual([{
        metric: 'dkg.query.internal_limit_total', value: 1, attributes: { limit: STORE_GRAPH_CATALOG_LIMIT_NAME },
      }]);
      expect(records.filter(entry => entry.module === 'graph-catalog' && entry.level === 'warn'
        && entry.message.includes('STORE_INTERNAL_LIMIT') && entry.message.includes('over it'))).toHaveLength(1);
    } finally { Logger.setSink(null); await store.close(); }
  });
