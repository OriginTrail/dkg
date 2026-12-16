import { join } from 'node:path';
import type { TripleStoreConfig } from './triple-store.js';

/** The persistent embedded store shared by SDK, daemon and standalone publisher. */
export function defaultEmbeddedStoreConfig(dataDir: string, options: { readOnly?: boolean } = {}): TripleStoreConfig {
  return { backend: 'oxigraph-worker', options: { path: join(dataDir, 'store.nq'), ...options } };
}
