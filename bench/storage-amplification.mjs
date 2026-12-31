import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OxigraphStore } from '../packages/storage/dist/adapters/oxigraph.js';
import { LogicalTotals } from './storage-amplification-totals.mjs';

const DEFAULT_SIZES = [100, 1_000, 5_000];
const MAX_SIZE = 100_000;
const SETTLE_MS = Number(process.env.DKG_BENCH_AMPLIFICATION_SETTLE_MS ?? 100);
const STAGES = [
  { name: 'wm', triplesPerAsset: 1 },
  { name: 'swm', triplesPerAsset: 1 },
  { name: 'context-projection', triplesPerAsset: 2 },
  { name: 'vm', triplesPerAsset: 3 },
  { name: 'lifecycle', triplesPerAsset: 2 },
];

function parseSizes() {
  const raw = process.env.DKG_BENCH_AMPLIFICATION_SIZES?.trim();
  const values = raw ? raw.split(',').map((value) => Number(value.trim())) : DEFAULT_SIZES;
  if (
    values.length === 0
    || values.some((value) => !Number.isSafeInteger(value) || value <= 0 || value > MAX_SIZE)
  ) {
    throw new Error(`DKG_BENCH_AMPLIFICATION_SIZES must contain positive integers <= ${MAX_SIZE}`);
  }
  return [...new Set(values)];
}

if (!Number.isSafeInteger(SETTLE_MS) || SETTLE_MS < 0 || SETTLE_MS > 60_000) {
  throw new Error('DKG_BENCH_AMPLIFICATION_SETTLE_MS must be an integer from 0 to 60000');
}

function uri(value) {
  return `urn:dkg:storage-amplification:${value}`;
}

function makeStageQuads(stage, cardinality, retainedAssets) {
  const graph = uri(`graph/${stage.name}`);
  const quads = [];
  for (let asset = 0; asset < retainedAssets; asset += 1) {
    const subject = uri(`asset/${stage.name}/${asset}`);
    for (let slot = 0; slot < stage.triplesPerAsset; slot += 1) {
      const suffix = cardinality === 'repeated-vocabulary' ? String(slot) : `${stage.name}/${asset}/${slot}`;
      quads.push({
        subject,
        predicate: uri(`predicate/${suffix}`),
        object: `"value-${suffix}"`,
        graph,
      });
    }
  }
  return quads;
}

async function assertSettledDirectory(path, persistPath) {
  const entries = await readdir(path);
  const unexpected = entries.filter((entry) => entry !== 'store.nq');
  if (unexpected.length > 0 || !entries.includes('store.nq')) {
    throw new Error(`reconciliation or temporary files remained after flush: ${entries.join(', ')}`);
  }
  const bytes = (await stat(persistPath)).size;
  if (bytes === 0) throw new Error('persisted store is empty after a non-empty benchmark stage');
  return bytes;
}

async function verifyRecovery(workDir, persistPath, cardinality, size, logicalTriples) {
  const reopened = new OxigraphStore(persistPath);
  const reopenedTripleCount = await reopened.countQuads();
  if (reopenedTripleCount !== logicalTriples) {
    throw new Error(`${cardinality}/${size}: restart lost triples (${reopenedTripleCount}/${logicalTriples})`);
  }
  // A clean flush is a no-op. Dirty the store without changing the final dataset.
  const marker = makeStageQuads({ name: 'rewrite', triplesPerAsset: 1 }, cardinality, 1);
  const original = await stat(persistPath, { bigint: true });
  await reopened.insert(marker);
  await reopened.delete(marker);
  await reopened.flush();
  const rewritten = await stat(persistPath, { bigint: true });
  if (original.ino === rewritten.ino) throw new Error('reopened snapshot was not replaced');
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  await reopened.close();
  const steadyStateBytes = await assertSettledDirectory(workDir, persistPath);
  const recovered = new OxigraphStore(persistPath);
  const recoveredTripleCount = await recovered.countQuads();
  await recovered.close();
  if (recoveredTripleCount !== logicalTriples) throw new Error('rewritten snapshot triple count drifted');
  return {
    verified: true,
    snapshotReplaced: true,
    recoveredTripleCount,
    mode: 'close-reopen-canonical-snapshot',
    steadyStateBytes,
    reopenedTripleCount,
  };
}

async function runScenario(size, cardinality) {
  const workDir = await mkdtemp(join(tmpdir(), 'dkg-storage-amplification-'));
  const persistPath = join(workDir, 'store.nq');
  const store = new OxigraphStore(persistPath);
  const totals = new LogicalTotals();
  const measurements = [];
  let previousDirectoryBytes = 0;
  let cumulativeFlushBytes = 0;
  let peakDirectoryBytes = previousDirectoryBytes;

  try {
    for (const stage of STAGES) {
      const quads = makeStageQuads(stage, cardinality, size);
      totals.add(quads);
      const { logicalBytes, logicalTriples, terms } = totals;
      await store.insert(quads);
      await store.flush();
      const currentFileBytes = await assertSettledDirectory(workDir, persistPath);
      // OxigraphStore writes a complete sibling snapshot before its atomic
      // rename. During that overlap the old and new snapshots coexist.
      const transientPeakBytes = previousDirectoryBytes + currentFileBytes;
      peakDirectoryBytes = Math.max(peakDirectoryBytes, transientPeakBytes);
      previousDirectoryBytes = currentFileBytes;
      cumulativeFlushBytes += currentFileBytes;

      if (await store.countQuads() !== logicalTriples) {
        throw new Error(`${cardinality}/${size}/${stage.name}: logical triple count drifted`);
      }

      measurements.push({
        stage: stage.name,
        retainedAssets: size,
        logicalTriples,
        uniqueTerms: terms.size,
        logicalBytes,
        physicalBytes: currentFileBytes,
        transientPeakBytes,
        cumulativeFlushBytes,
        writeAmplification: Number((cumulativeFlushBytes / logicalBytes).toFixed(4)),
        bytesPerRetainedAsset: Number((currentFileBytes / size).toFixed(2)),
      });
    }

    await store.close();
    await assertSettledDirectory(workDir, persistPath);
    const compactionRecovery = await verifyRecovery(workDir, persistPath, cardinality, size, totals.logicalTriples);
    peakDirectoryBytes = Math.max(peakDirectoryBytes, previousDirectoryBytes + compactionRecovery.steadyStateBytes);

    return {
      size,
      cardinality,
      measurements,
      peakDirectoryBytes,
      compactionRecovery,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function buildGuidance(results) {
  const terminalStage = STAGES.at(-1)?.name;
  const values = results.map((result) => {
    const measurement = result.measurements.find(({ stage }) => stage === terminalStage);
    if (measurement === undefined) {
      throw new Error(`${result.cardinality}/${result.size}: terminal lifecycle measurement is missing`);
    }
    return measurement.bytesPerRetainedAsset;
  });
  return {
    basis: 'Observed local Oxigraph persisted snapshots with short string literals and reconciliation disabled',
    bytesPerRetainedAsset: {
      minimumObserved: Math.min(...values),
      maximumObserved: Math.max(...values),
      scenarios: results.length,
    },
    use: 'Size capacity from the observed range for the matching vocabulary/cardinality mix, then add operational headroom for concurrent snapshots and backups.',
  };
}

const results = [];
for (const size of parseSizes()) {
  for (const cardinality of ['repeated-vocabulary', 'unique-predicates-and-literals']) {
    results.push(await runScenario(size, cardinality));
  }
}

console.log(JSON.stringify({
  benchmark: 'storage-amplification',
  generatedAt: new Date().toISOString(),
  node: process.version,
  store: 'OxigraphStore persisted N-Quads',
  settlePeriodMs: SETTLE_MS,
  reconciliation: { mode: 'disabled', asserted: true },
  stages: STAGES,
  results,
  capacityGuidance: buildGuidance(results),
}, null, 2));
