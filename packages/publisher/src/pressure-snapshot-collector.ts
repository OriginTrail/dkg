import { unlink } from 'node:fs/promises';
import type { SnapshotReserveRound } from './workspace-snapshot-gc-config.js';
import { checkSnapshotReferenceWithDeadline, type DirectorySnapshotLifecycleGate } from './workspace-snapshot-lifecycle.js';

const REFERENCE_PASS_MS = 5_000;
const REFERENCE_PASS_CANDIDATES = 32;
interface PressureCandidate { readonly hash: string; readonly path: string; readonly size: number; readonly mtimeMs: number }
type Cursor = Pick<PressureCandidate, 'mtimeMs' | 'path'>;
type CandidateOutcome =
  | { kind: 'retained' | 'referenced' | 'deleted' | 'busy' | 'missing' }
  | { kind: 'reference-failed' | 'delete-failed'; error: unknown };
interface PressureCollectorOptions {
  readonly isSnapshotReferenced?: (ref: string) => Promise<boolean>;
  readonly isRetired: (hash: string) => Promise<boolean>;
  /** Called under the exclusive lease; removes nothing if the file was written again. */
  readonly removeDerivedState: (hash: string) => Promise<unknown>;
  readonly log?: (message: string) => void;
}
function compareAge(left: Cursor, right: Cursor): number {
  return left.mtimeMs - right.mtimeMs || left.path.localeCompare(right.path);
}

/** Owns pressure-pass progress and leased candidate evaluation; finalized retirement keeps its own policy. */
export class PressureSnapshotCollector {
  private cursor?: Cursor;
  constructor(
    private readonly lifecycleGate: DirectorySnapshotLifecycleGate,
    private readonly options: PressureCollectorOptions,
  ) {}

  /** Without `round` it ends at the limit of a pass. */
  async collect(candidates: readonly PressureCandidate[], bytesNeeded: number, round?: SnapshotReserveRound): Promise<{
    deleted: number; bytes: number; referenced: number; busy: number; failed: number; derivedStateFailed: boolean; lookedAtAll: boolean;
  }> {
    const effects = { deleted: 0, bytes: 0, referenced: 0, busy: 0, failed: 0 };
    const deletedHashes: string[] = [];
    const sorted = [...candidates].sort(compareAge);
    const cursor = this.cursor;
    const resume = cursor ? sorted.findIndex(file => compareAge(file, cursor) > 0) : 0;
    const ordered = resume > 0 ? [...sorted.slice(resume), ...sorted.slice(0, resume)] : sorted;
    const passEndsAt = () => Math.min(Date.now() + REFERENCE_PASS_MS, round?.endsAtMs ?? Infinity);
    let deadline = passEndsAt();
    let examined = 0;
    let lookedAtAll = true;
    for (const file of ordered) {
      if (effects.bytes >= bytesNeeded) { lookedAtAll = false; break; }
      if (this.options.isSnapshotReferenced) {
        if (round?.lookedAt.has(file.path)) continue;
        if (examined >= REFERENCE_PASS_CANDIDATES || Date.now() >= deadline) {
          if (!await round?.goOn()) { lookedAtAll = false; break; }
          examined = 0;
          deadline = passEndsAt();
        }
        examined += 1;
        if (round) round.started = true;
        this.cursor = { mtimeMs: file.mtimeMs, path: file.path };
      }
      const outcome = await this.examine(file);
      // One in use by a reader or without an answer is looked at again.
      if (outcome.kind !== 'busy' && outcome.kind !== 'reference-failed') round?.lookedAt.add(file.path);
      if (outcome.kind === 'busy') effects.busy += 1;
      else if (outcome.kind === 'referenced') effects.referenced += 1;
      else if (outcome.kind === 'reference-failed' || outcome.kind === 'delete-failed') {
        effects.failed += 1;
        this.options.log?.(`[SWM-SNAPSHOT-GC] pressure collection ${outcome.kind} for ${file.hash}: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`);
        if (outcome.kind === 'reference-failed') { lookedAtAll = false; break; }
      } else if (outcome.kind === 'deleted') {
        effects.deleted += 1;
        effects.bytes += file.size;
        deletedHashes.push(file.hash);
      }
    }
    return { ...effects, lookedAtAll, derivedStateFailed: !await this.removeDerivedStates(deletedHashes) };
  }

  /**
   * After all files, so that a database that makes each call wait cannot hold up freeing the disk.
   * The first failure ends it: the files are gone all the same, and the index sweep retries the rows.
   */
  private async removeDerivedStates(hashes: readonly string[]): Promise<boolean> {
    for (const hash of hashes) {
      try {
        // A busy digest is being read or written again. The sweep looks at it later.
        await this.lifecycleGate.tryCollect(hash, () => this.options.removeDerivedState(hash));
      } catch (error) {
        this.options.log?.(`[SWM-SNAPSHOT-GC] pressure collection could not remove the derived state of ${hash}, leaving the rest to the sweep: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    }
    return true;
  }

  private async examine(file: PressureCandidate): Promise<CandidateOutcome> {
    try {
      return await this.lifecycleGate.tryCollect<CandidateOutcome>(file.hash, async () => {
        // A retirement may have been recorded after discovery. Keep it with the finalized collector.
        if (await this.options.isRetired(file.hash)) return { kind: 'retained' };
        if (this.options.isSnapshotReferenced) {
          try {
            if (await checkSnapshotReferenceWithDeadline(this.options.isSnapshotReferenced, `sha256:${file.hash}`)) {
              return { kind: 'referenced' };
            }
          } catch (error) {
            // Any primary-reference failure stops the pass, including ENOENT.
            return { kind: 'reference-failed', error };
          }
        }
        await unlink(file.path);
        return { kind: 'deleted' };
      }) ?? { kind: 'busy' };
    } catch (error) {
      // A filesystem ENOENT only means this candidate vanished; later candidates are still safe to examine.
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'delete-failed', error };
    }
  }
}
