import { createHash } from 'node:crypto';
import {
  readSnapshotSource, sameSnapshotSource, SnapshotSourceChangedError,
  type OpenedSnapshotSource, type SnapshotFileSource,
} from './workspace-snapshot-source.js';

interface SnapshotFacts { readonly count: number; readonly digest: string }
export interface SnapshotValidationEvidence extends SnapshotFacts {
  readonly source: SnapshotFileSource;
  readonly bytesDigest: string;
}

// The kernel can report identical nanosecond timestamps across in-place writes.
// A warm hit still reads bytes, but needs no decoded file, quads or canonical sort.
// Positional reads leave the descriptor at offset zero for a cache miss, and
// also work after readFile has advanced its cursor during full validation.
function fingerprint(source: OpenedSnapshotSource): Promise<string> {
  return source.read(async file => {
    const { size } = source.reference.identity;
    const buffer = Buffer.allocUnsafe(Math.min(size, 128 * 1024));
    const hash = createHash('sha256');
    for (let offset = 0; offset < size;) {
      const length = Math.min(size - offset, buffer.length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      if (!bytesRead) throw new SnapshotSourceChangedError();
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex');
  });
}

export async function observeSnapshot(
  source: OpenedSnapshotSource,
  cached: SnapshotValidationEvidence | undefined,
  measure: (raw: string) => SnapshotFacts | null,
): Promise<SnapshotValidationEvidence | null> {
  if (cached && sameSnapshotSource(cached.source, source.reference)
    && cached.bytesDigest === await fingerprint(source)) return cached;

  const raw = await readSnapshotSource(source);
  const facts = measure(raw);
  if (!facts) return null;
  // Fence the entire parse and semantic digest, including a repair that raced
  // the first read. Never cache facts for different (or invalid UTF-8) bytes.
  const bytesDigest = createHash('sha256').update(raw).digest('hex');
  if (bytesDigest !== await fingerprint(source)) throw new SnapshotSourceChangedError();
  return { source: source.reference, bytesDigest, ...facts };
}
