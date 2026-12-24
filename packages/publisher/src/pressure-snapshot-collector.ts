import { unlink } from 'node:fs/promises';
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
  readonly removeDerivedState: (hash: string) => Promise<void>;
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

  async collect(candidates: readonly PressureCandidate[], bytesNeeded: number): Promise<{
    deleted: number; bytes: number; referenced: number; busy: number; failed: number;
  }> {
    const effects = { deleted: 0, bytes: 0, referenced: 0, busy: 0, failed: 0 };
    const sorted = [...candidates].sort(compareAge);
    const cursor = this.cursor;
    const resume = cursor ? sorted.findIndex(file => compareAge(file, cursor) > 0) : 0;
    const ordered = resume > 0 ? [...sorted.slice(resume), ...sorted.slice(0, resume)] : sorted;
    const deadline = Date.now() + REFERENCE_PASS_MS;
    let examined = 0;
    for (const file of ordered) {
      if (effects.bytes >= bytesNeeded) break;
      if (this.options.isSnapshotReferenced) {
        if (examined >= REFERENCE_PASS_CANDIDATES || Date.now() >= deadline) break;
        examined += 1;
        this.cursor = { mtimeMs: file.mtimeMs, path: file.path };
      }
      const outcome = await this.examine(file);
      if (outcome.kind === 'busy') effects.busy += 1;
      else if (outcome.kind === 'referenced') effects.referenced += 1;
      else if (outcome.kind === 'reference-failed' || outcome.kind === 'delete-failed') {
        effects.failed += 1;
        this.options.log?.(`[SWM-SNAPSHOT-GC] pressure collection ${outcome.kind} for ${file.hash}: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`);
        if (outcome.kind === 'reference-failed') break;
      } else if (outcome.kind === 'deleted') {
        effects.deleted += 1;
        effects.bytes += file.size;
      }
    }
    return effects;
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
        try { await this.options.removeDerivedState(file.hash); }
        catch (error) {
          // The file is gone and its bytes are free: a leftover index row does not undo that.
          this.options.log?.(`[SWM-SNAPSHOT-GC] pressure collection left derived state of ${file.hash}: ${error instanceof Error ? error.message : String(error)}`);
        }
        return { kind: 'deleted' };
      }) ?? { kind: 'busy' };
    } catch (error) {
      // A filesystem ENOENT only means this candidate vanished; later candidates are still safe to examine.
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'delete-failed', error };
    }
  }
}
