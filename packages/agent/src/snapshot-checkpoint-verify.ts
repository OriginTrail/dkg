// SPDX-License-Identifier: Apache-2.0
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BoundedGzipCapacityError, gzipBounded, buildKnowledgeAssetUalFromOnChainIdV1 } from '@origintrail-official/dkg-core';
import { quadToBlazegraphNQuad } from '@origintrail-official/dkg-storage';
import { PublicSnapshotEvidence, coreTrustedGraphQuads } from './public-snapshot-evidence.js';
import { withSnapshotVerificationPool } from './snapshot-verification-pool.js';
import { decodeNegotiatedExactSyncResponse } from './sync/wire-compression.js';
import { checkpointAssetPath, checkpointSha256, readPinnedCheckpointFile, syncCheckpointDirectory, writeCheckpointFile,
  type SnapshotCheckpointEntry } from './snapshot-checkpoint-files.js';

export interface VerifiedSnapshotCheckpointAsset {
  index: number; ual: string; graph: string; metaGraph: string; root: string; version: string;
  publicQuads: number; dataSha256: string; metadataSha256: string;
}

const CODEC_CAPACITY_WAIT_MS = 25;

/**
 * A lane can reserve 48 MiB, half the process budget. Capacity waits must
 * observe both the pool's cancellation signal and the job's own deadline.
 */
async function whenCodecCapacityFrees<T>(
  codec: () => Promise<T>, signal: AbortSignal, assertCurrent: () => void,
): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    assertCurrent();
    try {
      return await codec();
    } catch (error) {
      if (!(error instanceof BoundedGzipCapacityError)) throw error;
    }
    try { await delay(CODEC_CAPACITY_WAIT_MS, undefined, { signal }); }
    catch (error) { signal.throwIfAborted(); throw error; }
  }
}

/** Entries are durable on acquisition and retain their staging allowance until consumed. */
export interface SnapshotCheckpointEntrySource {
  next(signal: AbortSignal): Promise<SnapshotCheckpointEntry | undefined>;
  consumed(entry: SnapshotCheckpointEntry): void;
}

/** The result is an isolated import candidate; it confers no live Edge coverage. */
export async function verifySnapshotCheckpoint(options: {
  directory: string; source: SnapshotCheckpointEntrySource; evidence: PublicSnapshotEvidence;
  signal: AbortSignal; assertCurrent(): void; maxWorkers?: number;
}): Promise<VerifiedSnapshotCheckpointAsset[]> {
  const { directory, source, evidence, signal } = options;
  signal.throwIfAborted(); options.assertCurrent();
  const maxWorkers = options.maxWorkers ?? 2;
  if (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 4)
    throw new RangeError('Invalid snapshot verifier count');
  const expected = evidence.snapshot.assets.map(a => buildKnowledgeAssetUalFromOnChainIdV1(
    evidence.snapshot.chainId, evidence.snapshot.assetStorage, BigInt(a.id)));
  const loadDirectory = join(directory, 'load');
  await mkdir(loadDirectory, { mode: 0o700 });
  let next = 0;
  const verified: VerifiedSnapshotCheckpointAsset[] = [];
  await withSnapshotVerificationPool({ contextGraphId: evidence.snapshot.contextGraphId, signal,
    // A lane owns at most one codec, reserving up to 16 MiB of input plus
    // twice its 16 MiB output ceiling. Two lanes fit the 96 MiB process
    // budget; three can exceed it even for tiny inputs. Keep the shared
    // pool's host limits and the codec's fail-fast overload protection.
    maxWorkers: Math.min(maxWorkers, 2),
    run: async lane => {
      for (;;) {
        lane.signal.throwIfAborted(); options.assertCurrent();
        const entry = await source.next(lane.signal);
        if (!entry) return;
        const index = next++;
        if (entry.index !== index || entry.ual !== expected[index]) throw new Error('Invalid checkpoint selection');
        try {
          const body = await readPinnedCheckpointFile(checkpointAssetPath(directory, index, 'body'), entry.bodySha256, 4 * 1024 * 1024);
          const metadata = await readPinnedCheckpointFile(checkpointAssetPath(directory, index, 'meta'), entry.metadataSha256, 66_000);
          const decoded = await whenCodecCapacityFrees(() =>
            decodeNegotiatedExactSyncResponse(body, { allowCompression: true, signal: lane.signal }), lane.signal, options.assertCurrent);
          if (decoded.bytes.length !== entry.plainBytes) throw new Error('Checkpoint expanded size mismatch');
          const asset = await lane.verify({ assetIndex: index, assetUal: entry.ual,
            metadataBytes: metadata, dataBytes: decoded.bytes });
          const authenticated = evidence.authenticate(asset, undefined, lane.signal).asset;
          // Only the verified quad collection may cross into the native parser.
          // Never reuse supplier bytes: its syntax can include rows our parser ignored.
          const safeData = Buffer.from(authenticated.dataQuads.map(q => `${quadToBlazegraphNQuad(q)}\n`).join(''));
          const compressed = await whenCodecCapacityFrees(() => gzipBounded(safeData, {
            maxInputBytes: 16 * 1024 * 1024, maxOutputBytes: 16 * 1024 * 1024,
            timeoutMs: 5_000, signal: lane.signal,
          }), lane.signal, options.assertCurrent);
          // This journal is empty. No current version or local control sidecar
          // exists to merge; authentication already supplied receiver-owned metadata.
          const safeMeta = Buffer.from(authenticated.metadataQuads.map(q => `${quadToBlazegraphNQuad(q)}\n`).join(''));
          lane.signal.throwIfAborted(); options.assertCurrent();
          await writeCheckpointFile(checkpointAssetPath(loadDirectory, index, 'verified.nq.gz'), compressed);
          await writeCheckpointFile(checkpointAssetPath(loadDirectory, index, 'verified.meta.nq'), safeMeta);
          verified[index] = { index, ual: asset.ual, graph: asset.assertionGraph, metaGraph: asset.metaGraph,
            root: asset.merkleRootHex, version: asset.assertionVersion.toString(), publicQuads: asset.dataQuads.length,
            dataSha256: checkpointSha256(compressed), metadataSha256: checkpointSha256(safeMeta) };
        } finally { source.consumed(entry); }
      }
    },
  });
  signal.throwIfAborted(); options.assertCurrent();
  if (verified.length !== expected.length || expected.some((_, i) => !verified[i])) throw new Error('Incomplete checkpoint verification');
  const trust = evidence.mode === 'core-cache' ? coreTrustedGraphQuads(evidence.snapshot.contextGraphId) : [];
  const trustBytes = trust.map(q => `${quadToBlazegraphNQuad(q)}\n`).join('');
  await writeCheckpointFile(join(loadDirectory, 'trust.nq'), trustBytes);
  await syncCheckpointDirectory(loadDirectory);
  return verified;
}
