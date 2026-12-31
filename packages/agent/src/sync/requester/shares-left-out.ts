// SPDX-License-Identifier: Apache-2.0

import { isStoreOperationTimeoutError, isStoreSchedulerBusyError, type Quad } from '@origintrail-official/dkg-storage';
import type { GraphScopedSwmRecoveryDescriptor } from '../graph-scoped-swm-head-parser.js';
import type { RecoverContextGraphSwmResult } from '../shared-memory-completion.js';
import { canonicalQuadKey } from './quad-key.js';
import type { RecoveryExecutionAdmission } from './recovery-execution-guard.js';
import type { SwmRecoveryStore } from './swm-recovery-apply.js';
import type { SharedMemorySnapshotMaterializer } from './swm-snapshot-materializer.js';

const MAX_NOTED = 1_000;
const NOTED_FOR_MS = 24 * 60 * 60_000;
const MAX_REASON_CHARS = 300;
const noted = new Set<string>();
let firstNotedAt = 0;

/**
 * Note a share that the store did not take, with its asset: once a day for
 * each reason, however often it is tried again, and a thousand at most.
 */
export function noteShareLeftOut(
  warn: (message: string) => void,
  contextGraphId: string,
  { kaUal, assertionVersion, publicQuadsDigest }: GraphScopedSwmRecoveryDescriptor,
  error: unknown,
): void {
  const reason = (error instanceof Error ? error.message : String(error)).slice(0, MAX_REASON_CHARS);
  const key = JSON.stringify([contextGraphId, kaUal, publicQuadsDigest, reason]);
  if (Date.now() - firstNotedAt >= NOTED_FOR_MS) noted.clear();
  if (noted.has(key)) return;
  if (noted.size >= MAX_NOTED) return;
  if (noted.size === 0) firstNotedAt = Date.now();
  noted.add(key);
  warn(`Shared memory of "${contextGraphId}": version ${assertionVersion} of ${kaUal} could not be stored and is left out; `
    + `later rounds try it again: ${reason}`);
  if (noted.size === MAX_NOTED) warn(`${MAX_NOTED} shares were left out since ${new Date(firstNotedAt).toISOString()}; the next ones are not listed until a day after that`);
}

/** A round stored everything but some shares. It does not count as complete, so the usual next one tries them again. */
export class SharesLeftOutError extends Error {
  override readonly name = 'SharesLeftOutError';
  constructor(count: number, readonly recovered: RecoverContextGraphSwmResult) {
    super(`${count} share(s) could not be stored; everything else of the round is stored`);
  }
}

/** The shares that one recovery round leaves out because the store did not take them, so that the others still arrive. */
export class SharesLeftOut {
  readonly #shares = new Set<GraphScopedSwmRecoveryDescriptor>();
  /** The last trial ran out of time, and nothing was stored since. */
  #slow = false;

  constructor(
    private readonly contextGraphId: string,
    private readonly snapshotMaterializer: Pick<SharedMemorySnapshotMaterializer, 'readStoredHead'>,
    private readonly store: SwmRecoveryStore,
    private readonly warn: (message: string) => void,
  ) {}

  /**
   * What `write` gives, or undefined when the store did not take this share.
   * When it does not answer either, or takes no other write, that concerns every share, and the failure stands.
   */
  async unlessRefused<T>(
    descriptor: GraphScopedSwmRecoveryDescriptor,
    boundary: Pick<RecoveryExecutionAdmission, 'assertCurrent'>,
    write: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      const written = await write();
      this.#slow = false;
      return written;
    } catch (error) {
      boundary.assertCurrent();
      try {
        await this.snapshotMaterializer.readStoredHead(descriptor);
        await this.#tryAnotherWrite();
      } catch {
        throw error;
      }
      this.#shares.add(descriptor);
      noteShareLeftOut(this.warn, this.contextGraphId, descriptor, error);
      return undefined;
    }
  }

  /** One small write. That it takes too long says little about a busy store, but twice with nothing stored in between is enough. */
  async #tryAnotherWrite(): Promise<void> {
    try {
      if (!this.store.tryToWrite) throw new Error('This store has no way to try a write');
      await this.store.tryToWrite();
      this.#slow = false;
    } catch (error) {
      if (this.#slow || !(isStoreOperationTimeoutError(error) || isStoreSchedulerBusyError(error))) throw error;
      this.#slow = true;
    }
  }

  has(descriptor: GraphScopedSwmRecoveryDescriptor): boolean {
    return this.#shares.has(descriptor);
  }

  /** Without the rows that would name content that is not here. */
  withoutTheirRows(rows: readonly Quad[]): readonly Quad[] {
    if (this.#shares.size === 0) return rows;
    const theirs = new Set([...this.#shares].flatMap(({ metadataQuads }) => metadataQuads.map(canonicalQuadKey)));
    return rows.filter((row) => !theirs.has(canonicalQuadKey(row)));
  }

  /** The end of a round that stored everything else. */
  endRound(recovered: RecoverContextGraphSwmResult): RecoverContextGraphSwmResult {
    if (this.#shares.size > 0) throw new SharesLeftOutError(this.#shares.size, recovered);
    return recovered;
  }
}
