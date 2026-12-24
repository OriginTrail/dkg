// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import { ownProcess } from '../../../scripts/testing/owned-process.mjs';

it.each(['pending', 'flushed'])('restores the last complete snapshot after SIGKILL with the next write %s', async phase => {
  const directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-crash-'));
  const path = join(directory, 'store.nq');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/snapshot-crash.mjs', import.meta.url)), path, phase],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const owner = ownProcess(child, { label: 'Snapshot crash fixture' });
  try {
    await owner.ready(({ stdout }: { stdout: () => string }) => stdout().includes('crash-ready') ? true : undefined);
    child.kill('SIGKILL');
    await owner.closed;
    const reopened = new OxigraphStore(path, { readOnly: true });
    try {
      expect(await reopened.countQuads()).toBe(phase === 'flushed' ? 2 : 1);
      expect(await reopened.query('ASK { GRAPH <urn:graph> { <urn:first> <urn:value> "saved" } }'))
        .toEqual({ type: 'boolean', value: true });
    } finally { await reopened.close(); }
  } finally { await owner.stop(); await rm(directory, { recursive: true, force: true }); }
});
