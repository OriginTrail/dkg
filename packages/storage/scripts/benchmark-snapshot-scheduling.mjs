// SPDX-License-Identifier: Apache-2.0
// Build storage first. This measures the production snapshot owner with real native capture and disk writes.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import oxigraph from 'oxigraph';
import { OxigraphSnapshotWriter } from '../dist/adapters/oxigraph-snapshot-writer.js';

const retained = Number(process.env.SNAPSHOT_QUADS ?? 100_000);
const bursts = Number(process.env.SNAPSHOT_BURSTS ?? 50);
if (![retained, bursts].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('Positive integer counts required');
for (const fixed of [50, undefined]) {
  const directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-bench-'));
  const store = new oxigraph.Store();
  const quad = i => oxigraph.quad(oxigraph.namedNode(`urn:asset:${i}`), oxigraph.namedNode('urn:value'),
    oxigraph.literal(`value-${i}`), oxigraph.namedNode('urn:graph'));
  for (let i = 0; i < retained; i++) store.add(quad(i));
  let snapshots = 0;
  const writer = new OxigraphSnapshotWriter(join(directory, 'store.nq'), () => { snapshots++; return store.match(); }, fixed);
  try {
    await writer.flush();
    snapshots = 0;
    const start = performance.now(), cpuStart = process.cpuUsage();
    for (let i = 0; i < bursts; i++) {
      store.add(quad(retained + i));
      writer.schedule();
      await delay(20);
    }
    await writer.flush();
    const cpu = process.cpuUsage(cpuStart);
    console.log(JSON.stringify({ mode: fixed === undefined ? 'adaptive' : 'fixed-50ms', retained, bursts,
      snapshotsIncludingFinalBarrier: snapshots, elapsedMs: Math.round(performance.now() - start),
      cpuMs: Math.round((cpu.user + cpu.system) / 1000), finalQuads: store.size }));
  } finally { await writer.flush(); store.update('CLEAR ALL'); await rm(directory, { recursive: true, force: true }); }
}
