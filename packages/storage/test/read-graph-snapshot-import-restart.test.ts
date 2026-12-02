// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { MemoryLayer, readGraphIri, readScope } from '@origintrail-official/dkg-core';
import { OxigraphStore, ReadGraphStore, readGraphBackendRuntime, buildReadGraph } from '../src/index.js';
import { readStoredReadGraphRow } from '../src/read-graph/rebuild.js';
import { killWriterOnLine } from './helpers/killed-writer-process.js';

it('keeps an interrupted bulk import durably dirty until a fresh process rebuilds the full union', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'read-graph-bulk-kill-'));
  const path = join(dir, 'store.nq');
  const contextGraphId = `bulk-crash-${randomUUID()}`;
  const readGraph = readGraphIri({ scope: readScope(contextGraphId), layer: MemoryLayer.SharedWorkingMemory });
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/read-graph-bulk-import-kill-writer.ts', import.meta.url))], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)),
      env: { ...process.env, DKG_BULK_PATH: path, DKG_BULK_CG: contextGraphId }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    await killWriterOnLine(child, line => line === 'bulk-durable', 0, 'The bulk importer');
    const raw = new OxigraphStore(path);
    try {
      const stored = await readStoredReadGraphRow(raw, readGraph);
      expect(stored.damaged).toBe(false);
      expect(stored.row?.state).toBe('dirty');
      expect(await raw.countQuads(readGraph)).toBe(16);
      const store = new ReadGraphStore(raw, readGraphBackendRuntime(undefined), 'oxigraph');
      store.runtime.mirror.set(stored.row!);
      expect((await buildReadGraph({ store, batching: { pauseRatio: 0 } }, {
        scope: readScope(contextGraphId), layer: MemoryLayer.SharedWorkingMemory,
      })).outcome).toBe('done');
      expect((await readStoredReadGraphRow(raw, readGraph)).row?.state).toBe('ready');
      expect(await raw.countQuads(readGraph)).toBe(20);
    } finally { await raw.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 120_000);
