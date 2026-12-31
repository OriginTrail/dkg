import type { DatabaseSync } from 'node:sqlite';
import { VerifiedGraphScopedFinalizationEvidenceCodec } from './finalization-graph-envelope.js';
import {
  type FinalizationRecoveryEntry,
  type FinalizationRecoveryHealth,
  type FinalizationRecoveryAttemptPolicy,
  type FinalizationRecoveryAttemptResult,
  type FinalizationRecoveryVerifiedEvidenceCommit,
  type FinalizationRecoveryReceiveInput,
  type FinalizationRecoveryReceiveResult,
  type FinalizationRecoverySettledPublisherUpgradeResult,
  type FinalizationRecoveryState,
  type FinalizationRecoveryTransitionResult,
  type FinalizationRecoveryStore,
  type FinalizationRecoveryVerifyResult,
  planFinalizationRecoveryVerifiedEvidenceTransition,
  planFinalizationRecoveryAttempt,
} from './finalization-recovery-store.js';
import {
  finalizationEnvelopeSha256,
  finalizationRecoveryRowToEntry,
} from './finalization-recovery-sqlite-codec.js';
import {
  fsyncFinalizationRecoveryDatabase,
  openFinalizationRecoveryDatabase,
} from './finalization-recovery-sqlite-schema.js';
import {
  admitByParkingStableFailuresWithinTransaction,
  type FinalizationRecoveryDisplacement,
} from './finalization-recovery-sqlite-displacement.js';
import {
  finalizationRecoveryCapacityHealth,
  hasFinalizationRecoveryCapacity,
  hasFinalizationRecoveryDeferredCapacity,
  pruneFinalizationRecoveryRowsWithinTransaction,
  readFinalizationRecoveryCapacity,
  readFinalizationRecoveryDeferredCapacity,
  resolveFinalizationRecoveryRetentionPolicy,
  type FinalizationRecoveryRetentionOptions,
  type FinalizationRecoveryRetentionPolicy,
} from './finalization-recovery-sqlite-policy.js';
import {
  insertLiveFinalizationWithinTransaction,
  insertPendingFinalizationWithinTransaction,
  pendingRowToReceiveInput,
  type PendingFinalizationRow,
} from './finalization-recovery-sqlite-rows.js';

export type {
  FinalizationRecoveryDisplacement,
} from './finalization-recovery-sqlite-displacement.js';

/** Observers the store calls after it commits a change; a throwing observer never undoes it. */
export interface SqliteFinalizationRecoveryStoreObservers {
  /** Called after a live entry has been parked to admit a new finalization. */
  onDisplaced?: (displacement: FinalizationRecoveryDisplacement) => void;
}

export type SqliteFinalizationRecoveryStoreOptions =
  FinalizationRecoveryRetentionOptions & SqliteFinalizationRecoveryStoreObservers;

const DUE_FINALIZATION_SQL_PREDICATE = `
  (
    state IN ('RECEIVED','VERIFIED','REORGED')
    OR (
      state = 'SETTLED'
      AND (publisher_upgrade_pending = 1 OR next_attempt_at IS NOT NULL)
    )
  )
  AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
`;

function sameFinalizationRecoveryIdentity(
  existing: FinalizationRecoveryEntry,
  input: FinalizationRecoveryReceiveInput,
): boolean {
  return existing.chainId === input.chainId
    && existing.contextGraphId === input.contextGraphId
    && existing.ual === input.ual
    && existing.txHash.toLowerCase() === input.txHash.toLowerCase()
    && existing.assertionVersion === input.assertionVersion
    && existing.merkleRoot.toLowerCase() === input.merkleRoot.toLowerCase()
    && existing.kaId === input.kaId
    && existing.batchId === input.batchId
    && existing.targetContextGraphId === input.targetContextGraphId;
}

function samePendingFinalization(
  row: PendingFinalizationRow,
  input: FinalizationRecoveryReceiveInput,
  digest: string,
): boolean {
  return row.envelope_sha256 === digest
    && Buffer.from(row.raw_envelope).equals(Buffer.from(input.rawMessage))
    && row.chain_id === input.chainId
    && row.context_graph_id === input.contextGraphId
    && row.ual === input.ual
    && row.tx_hash.toLowerCase() === input.txHash.toLowerCase()
    && row.assertion_version === input.assertionVersion
    && row.merkle_root.toLowerCase() === input.merkleRoot.toLowerCase()
    && row.ka_id === input.kaId
    && row.batch_id === input.batchId
    && (row.target_context_graph_id ?? undefined) === input.targetContextGraphId;
}

export class SqliteFinalizationRecoveryStore implements FinalizationRecoveryStore {
  #closed = false;
  #closing = false;
  #closePromise: Promise<void> | undefined;
  #mutationTail: Promise<void> = Promise.resolve();
  readonly #policy: FinalizationRecoveryRetentionPolicy;
  readonly #onDisplaced: SqliteFinalizationRecoveryStoreObservers['onDisplaced'];

  private constructor(
    readonly databasePath: string,
    private readonly database: DatabaseSync,
    options: SqliteFinalizationRecoveryStoreOptions,
  ) {
    this.#policy = resolveFinalizationRecoveryRetentionPolicy(options);
    this.#onDisplaced = options.onDisplaced;
  }

  static async open(
    dataDir: string,
    options: SqliteFinalizationRecoveryStoreOptions = {},
  ): Promise<SqliteFinalizationRecoveryStore> {
    const opened = await openFinalizationRecoveryDatabase(dataDir);
    return new SqliteFinalizationRecoveryStore(
      opened.databasePath,
      opened.database,
      options,
    );
  }

  get closed(): boolean {
    return this.#closed;
  }

  async get(key: string): Promise<FinalizationRecoveryEntry | undefined> {
    if (this.#closed || this.#closing) return undefined;
    await this.#mutationTail;
    if (this.#closed) return undefined;
    const row = this.database.prepare(
      'SELECT * FROM finalization_inbox_v1 WHERE key = ?',
    ).get(key);
    return row ? finalizationRecoveryRowToEntry(row) : undefined;
  }

  receive(input: FinalizationRecoveryReceiveInput): Promise<FinalizationRecoveryReceiveResult> {
    if (this.#closed || this.#closing) return Promise.resolve({ status: 'closed' });
    return this.mutate(() => {
      if (this.#closed) return { status: 'closed' };
      if (input.rawMessage.byteLength > this.#policy.maxEnvelopeBytes) {
        return { status: 'capacity' };
      }
      this.prune();
      const existingRow = this.database.prepare(
        'SELECT * FROM finalization_inbox_v1 WHERE key = ?',
      ).get(input.key);
      const digest = finalizationEnvelopeSha256(input.rawMessage);
      if (existingRow) {
        const existing = finalizationRecoveryRowToEntry(existingRow);
        const sameEnvelope = existing.envelopeSha256 === digest
          && Buffer.from(existing.rawMessage).equals(Buffer.from(input.rawMessage));
        if (existing.state === 'REORGED') {
          return sameEnvelope && sameFinalizationRecoveryIdentity(existing, input)
            ? { status: 'existing', entry: existing }
            : { status: 'conflict' };
        }
        if (existing.state === 'SETTLED') {
          return sameEnvelope && sameFinalizationRecoveryIdentity(existing, input)
            ? { status: 'existing', entry: existing }
            : { status: 'conflict' };
        }
        if (
          !sameEnvelope
          || existing.chainId !== input.chainId
          || existing.contextGraphId !== input.contextGraphId
          || existing.ual !== input.ual
          || existing.txHash.toLowerCase() !== input.txHash.toLowerCase()
        ) return { status: 'conflict' };
        return { status: 'existing', entry: existing };
      }
      const pendingRow = this.database.prepare(
        'SELECT * FROM finalization_pending_v2 WHERE key = ?',
      ).get(input.key) as PendingFinalizationRow | undefined;
      if (pendingRow) {
        try {
          pendingRowToReceiveInput(pendingRow);
          return samePendingFinalization(pendingRow, input, digest)
            ? { status: 'pending' }
            : { status: 'conflict' };
        } catch {
          this.database.prepare(
            'DELETE FROM finalization_pending_v2 WHERE key = ?',
          ).run(pendingRow.key);
          return { status: 'conflict' };
        }
      }
      const now = this.#policy.now();
      const times = { createdAt: now, updatedAt: now };
      let displaced: FinalizationRecoveryDisplacement[] = [];
      if (hasFinalizationRecoveryCapacity(this.database, this.#policy, input)) {
        this.transaction(() => {
          insertLiveFinalizationWithinTransaction(this.database, input, digest, times);
        });
      } else {
        let admitted = false;
        this.transaction(() => {
          const parked = admitByParkingStableFailuresWithinTransaction(
            this.database,
            this.#policy,
            input,
            now,
          );
          if (!parked) return;
          displaced = parked;
          insertLiveFinalizationWithinTransaction(this.database, input, digest, times);
          admitted = true;
        });
        if (!admitted) {
          if (!hasFinalizationRecoveryDeferredCapacity(this.database, this.#policy, input)) {
            return { status: 'capacity' };
          }
          this.transaction(() => {
            insertPendingFinalizationWithinTransaction(this.database, input, digest, times);
          });
          return { status: 'pending' };
        }
      }
      this.notifyDisplaced(displaced);
      const row = this.database.prepare(
        'SELECT * FROM finalization_inbox_v1 WHERE key = ?',
      ).get(input.key);
      if (!row) throw new Error('Finalization inbox insert returned no row');
      return { status: 'inserted', entry: finalizationRecoveryRowToEntry(row) };
    });
  }

  private notifyDisplaced(displaced: readonly FinalizationRecoveryDisplacement[]): void {
    if (!this.#onDisplaced) return;
    for (const displacement of displaced) {
      try {
        this.#onDisplaced(displacement);
      } catch { /* an observer never fails admission */ }
    }
  }

  promotePending(limit: number): Promise<number> {
    if (this.#closed || this.#closing) return Promise.resolve(0);
    const boundedLimit = Math.max(1, Math.trunc(limit));
    return this.mutate(() => {
      if (this.#closed) return 0;
      let promoted = 0;
      this.transaction(() => {
        const now = this.#policy.now();
        pruneFinalizationRecoveryRowsWithinTransaction(this.database, this.#policy, now);
        const rows = this.database.prepare(`
          SELECT * FROM finalization_pending_v2
          ORDER BY created_at ASC, key ASC
          LIMIT ?
        `).all(this.#policy.maxDeferredEntries) as unknown as PendingFinalizationRow[];
        for (const row of rows) {
          if (promoted >= boundedLimit) break;
          let input: FinalizationRecoveryReceiveInput;
          try {
            input = pendingRowToReceiveInput(row);
          } catch {
            this.database.prepare(
              'DELETE FROM finalization_pending_v2 WHERE key = ?',
            ).run(row.key);
            continue;
          }
          // Parked entries, including ones parked to make room, only take
          // free capacity: they never displace another entry. One parked to
          // make room comes back with a fresh retry state (see
          // parkLiveFinalizationWithinTransaction).
          if (!hasFinalizationRecoveryCapacity(this.database, this.#policy, input)) {
            continue;
          }
          insertLiveFinalizationWithinTransaction(this.database, input, row.envelope_sha256, {
            createdAt: row.created_at,
            updatedAt: now,
            trustedPublisherPeerId: row.trusted_publisher_peer_id ?? undefined,
          });
          this.database.prepare(
            'DELETE FROM finalization_pending_v2 WHERE key = ?',
          ).run(row.key);
          promoted += 1;
        }
      });
      return promoted;
    });
  }

  recordPendingTrustedPublisher(
    key: string,
    publisherPeerId: string,
  ): Promise<boolean> {
    if (
      this.#closed
      || this.#closing
      || publisherPeerId.length === 0
      || publisherPeerId.trim() !== publisherPeerId
    ) return Promise.resolve(false);
    return this.mutate(() => {
      if (this.#closed) return false;
      const result = this.database.prepare(`
        UPDATE finalization_pending_v2
        SET trusted_publisher_peer_id = ?, updated_at = ?
        WHERE key = ?
          AND (
            trusted_publisher_peer_id IS NULL
            OR trusted_publisher_peer_id = ?
          )
      `).run(publisherPeerId, this.#policy.now(), key, publisherPeerId);
      return result.changes > 0;
    });
  }

  recordTrustedPublisher(
    key: string,
    generation: number,
    publisherPeerId: string,
  ): Promise<boolean> {
    if (
      this.#closed
      || this.#closing
      || publisherPeerId.length === 0
      || publisherPeerId.trim() !== publisherPeerId
    ) return Promise.resolve(false);
    return this.mutate(() => {
      if (this.#closed) return false;
      const now = this.#policy.now();
      const result = this.database.prepare(`
        UPDATE finalization_inbox_v1
        SET trusted_publisher_peer_id = ?, updated_at = ?
        WHERE key = ? AND generation = ?
          AND state IN ('RECEIVED','VERIFIED','REORGED')
          AND (
            trusted_publisher_peer_id IS NULL
            OR trusted_publisher_peer_id = ?
          )
      `).run(publisherPeerId, now, key, generation, publisherPeerId);
      return result.changes > 0;
    });
  }

  recordSettledPublisherUpgrade(
    key: string,
    generation: number,
    publisherPeerId: string,
  ): Promise<FinalizationRecoverySettledPublisherUpgradeResult> {
    if (this.#closed || this.#closing) return Promise.resolve({ status: 'closed' });
    if (
      publisherPeerId.length === 0
      || publisherPeerId.trim() !== publisherPeerId
    ) return Promise.resolve({ status: 'conflict' });
    return this.mutate(() => this.transaction<FinalizationRecoverySettledPublisherUpgradeResult>(() => {
      if (this.#closed) return { status: 'closed' };
      const row = this.database.prepare(
        'SELECT * FROM finalization_inbox_v1 WHERE key = ?',
      ).get(key);
      if (!row) return { status: 'missing' };
      const current = finalizationRecoveryRowToEntry(row);
      if (
        current.state !== 'SETTLED'
        || current.generation !== generation
        || (
          current.trustedPublisherPeerId !== undefined
          && current.trustedPublisherPeerId !== publisherPeerId
        )
      ) return { status: 'conflict' };
      if (current.publisherUpgradePending) {
        return { status: 'existing', entry: current };
      }
      const now = this.#policy.now();
      const result = this.database.prepare(`
        UPDATE finalization_inbox_v1
        SET trusted_publisher_peer_id = ?,
            publisher_upgrade_pending = 1,
            updated_at = ?
        WHERE key = ? AND generation = ? AND state = 'SETTLED'
          AND publisher_upgrade_pending = 0
          AND (
            trusted_publisher_peer_id IS NULL
            OR trusted_publisher_peer_id = ?
          )
      `).run(
        publisherPeerId,
        now,
        key,
        generation,
        publisherPeerId,
      );
      if (result.changes === 0) return { status: 'conflict' };
      return {
        status: 'recorded',
        entry: { ...current, trustedPublisherPeerId: publisherPeerId,
          publisherUpgradePending: true, updatedAt: now },
      };
    }));
  }

  rearmSettledWithTrustedPublisher(
    key: string,
    generation: number,
    publisherPeerId: string,
    lastError: string,
  ): Promise<boolean> {
    if (
      this.#closed
      || this.#closing
      || publisherPeerId.length === 0
      || publisherPeerId.trim() !== publisherPeerId
    ) return Promise.resolve(false);
    return this.mutate(() => {
      if (this.#closed) return false;
      let changed = false;
      this.transaction(() => {
        const now = this.#policy.now();
        const result = this.database.prepare(`
          UPDATE finalization_inbox_v1
          SET state = 'REORGED',
              trusted_publisher_peer_id = ?,
              block_number = NULL,
              block_hash = NULL,
              tx_index = NULL,
              publisher_address = NULL,
              author_address = NULL,
              verified_evidence_json = NULL,
              generation = generation + 1,
              attempt_count = 0,
              failure_signature = NULL,
              failure_streak = 0,
              next_attempt_at = NULL,
              last_error = ?,
              updated_at = ?
          WHERE key = ? AND generation = ? AND state = 'SETTLED'
            AND publisher_upgrade_pending = 1
            AND trusted_publisher_peer_id = ?
        `).run(
          publisherPeerId,
          lastError,
          now,
          key,
          generation,
          publisherPeerId,
        );
        changed = result.changes > 0;
      });
      return changed;
    });
  }

  commitVerifiedEvidence(
    key: string,
    generation: number,
    commit: FinalizationRecoveryVerifiedEvidenceCommit,
  ): Promise<FinalizationRecoveryVerifyResult> {
    if (this.#closed || this.#closing) return Promise.resolve({ status: 'closed' });
    return this.mutate(() => {
      if (this.#closed) return { status: 'closed' };
      return this.commitVerifiedEvidenceWithinTransaction(
        key,
        generation,
        commit,
      );
    });
  }

  private commitVerifiedEvidenceWithinTransaction(
    key: string,
    generation: number,
    commit: FinalizationRecoveryVerifiedEvidenceCommit,
  ): FinalizationRecoveryVerifyResult {
    let outcome: FinalizationRecoveryVerifyResult = { status: 'conflict' };
    this.transaction(() => {
      const row = this.database.prepare(
        'SELECT * FROM finalization_inbox_v1 WHERE key = ?',
      ).get(key);
      if (!row) {
        outcome = { status: 'missing' };
        return;
      }
      const current = finalizationRecoveryRowToEntry(row);
      const plan = planFinalizationRecoveryVerifiedEvidenceTransition(
        current,
        generation,
        commit,
      );
      if (plan.status === 'existing') {
        outcome = plan;
        return;
      }
      if (plan.status === 'conflict') return;
      const { fields } = plan;
      const update = this.database.prepare(`
        UPDATE finalization_inbox_v1
        SET state = ?,
            block_number = ?,
            block_hash = ?,
            tx_index = ?,
            publisher_address = ?,
            author_address = ?,
            verified_evidence_json = ?,
            generation = ?,
            attempt_count = ?,
            failure_signature = ?,
            failure_streak = ?,
            next_attempt_at = ?,
            last_error = ?,
            updated_at = ?
        WHERE key = ? AND generation = ? AND state = ?
          AND verified_evidence_json IS NULL
      `).run(
        fields.state,
        fields.verifiedEvidence.blockNumber,
        fields.verifiedEvidence.blockHash,
        fields.verifiedEvidence.txIndex,
        fields.verifiedEvidence.publisherAddress,
        fields.verifiedEvidence.authorAddress ?? null,
        JSON.stringify(fields.verifiedEvidence),
        fields.generation,
        fields.attemptCount,
        fields.failureSignature,
        fields.failureStreak,
        fields.nextAttemptAt,
        fields.lastError,
        this.#policy.now(),
        key,
        generation,
        current.state,
      );
      if (update.changes === 0) return;
      const updated = this.database.prepare(
        'SELECT * FROM finalization_inbox_v1 WHERE key = ?',
      ).get(key);
      if (!updated) {
        outcome = { status: 'missing' };
        return;
      }
      const entry = finalizationRecoveryRowToEntry(updated);
      if (
        (entry.state === 'VERIFIED' || entry.state === 'SETTLED')
        && entry.generation === fields.generation
        && VerifiedGraphScopedFinalizationEvidenceCodec.same(
          entry.verifiedEvidence,
          fields.verifiedEvidence,
        )
      ) outcome = { status: 'verified', entry };
    });
    return outcome;
  }

  markReorged(key: string, generation: number, lastError: string): Promise<boolean> {
    if (this.#closed || this.#closing) return Promise.resolve(false);
    return this.mutate(() => {
      if (this.#closed) return false;
      let changed = false;
      this.transaction(() => {
        const now = this.#policy.now();
        const result = this.database.prepare(`
          UPDATE finalization_inbox_v1
          SET state = 'REORGED',
              block_number = NULL,
              block_hash = NULL,
              tx_index = NULL,
              publisher_address = NULL,
              author_address = NULL,
              verified_evidence_json = NULL,
              generation = generation + 1,
              attempt_count = 0,
              failure_signature = NULL,
              failure_streak = 0,
              next_attempt_at = NULL,
              last_error = ?,
              updated_at = ?
          WHERE key = ? AND generation = ? AND state IN ('RECEIVED','VERIFIED','SETTLED')
        `).run(lastError, now, key, generation);
        changed = result.changes > 0;
      });
      return changed;
    });
  }

  clearSettledRetry(key: string, generation: number, endPublisherUpgrade = false): Promise<void> {
    if (this.#closed || this.#closing) return Promise.resolve();
    return this.mutate(() => {
      if (this.#closed) return;
      this.database.prepare(`
        UPDATE finalization_inbox_v1
        SET attempt_count = 0,
            failure_signature = NULL,
            failure_streak = 0,
            next_attempt_at = NULL,
            last_error = NULL,
            publisher_upgrade_pending = CASE WHEN ? = 1 THEN 0 ELSE publisher_upgrade_pending END,
            updated_at = ?
        WHERE key = ? AND generation = ? AND state = 'SETTLED'
      `).run(endPublisherUpgrade ? 1 : 0, this.#policy.now(), key, generation);
    });
  }

  rejectSettled(key: string, generation: number, lastError: string): Promise<boolean> {
    if (this.#closed || this.#closing) return Promise.resolve(false);
    return this.mutate(() => {
      if (this.#closed) return false;
      let changed = false;
      this.transaction(() => {
        const now = this.#policy.now();
        const result = this.database.prepare(`
          UPDATE finalization_inbox_v1
          SET state = 'REJECTED',
              publisher_upgrade_pending = 0,
              failure_signature = NULL,
              failure_streak = 0,
              next_attempt_at = NULL,
              last_error = ?,
              updated_at = ?
          WHERE key = ? AND generation = ? AND state = 'SETTLED'
        `).run(lastError, now, key, generation);
        changed = result.changes > 0;
        pruneFinalizationRecoveryRowsWithinTransaction(this.database, this.#policy, now);
      });
      return changed;
    });
  }

  isAttemptDue(entry: FinalizationRecoveryEntry): boolean {
    return entry.nextAttemptAt === undefined || entry.nextAttemptAt <= this.#policy.now();
  }

  async listDue(limit: number): Promise<FinalizationRecoveryEntry[]> {
    if (this.#closed || this.#closing) return [];
    if (!Number.isFinite(limit)) return [];
    const boundedLimit = Math.min(
      this.#policy.maxEntries,
      Math.max(0, Math.trunc(limit)),
    );
    if (boundedLimit === 0) return [];
    await this.#mutationTail;
    if (this.#closed) return [];
    const now = this.#policy.now();
    return this.database.prepare(`
      SELECT * FROM finalization_inbox_v1
      WHERE ${DUE_FINALIZATION_SQL_PREDICATE}
      ORDER BY COALESCE(next_attempt_at, updated_at), updated_at, key
      LIMIT ?
    `).all(now, boundedLimit).map(finalizationRecoveryRowToEntry);
  }

  async listForKnowledgeAsset(input: {
    chainId: string;
    contextGraphId: string;
    ual: string;
    kaId: string;
  }): Promise<FinalizationRecoveryEntry[]> {
    if (this.#closed || this.#closing) return [];
    await this.#mutationTail;
    if (this.#closed) return [];
    // Future-due SETTLED rows must remain visible so reconciliation can keep
    // the current ordinal pending without issuing another receipt RPC early.
    return this.database.prepare(`
      SELECT * FROM finalization_inbox_v1
      WHERE chain_id = ? AND context_graph_id = ? AND ual = ? AND ka_id = ?
        AND state IN ('RECEIVED','VERIFIED','REORGED','SETTLED')
      ORDER BY created_at, key
    `).all(
      input.chainId,
      input.contextGraphId,
      input.ual,
      input.kaId,
    )
      .map(finalizationRecoveryRowToEntry);
  }

  /** Bounded diagnostic/test snapshot; raw bytes never cross the HTTP status surface. */
  async list(): Promise<FinalizationRecoveryEntry[]> {
    if (this.#closed || this.#closing) return [];
    await this.#mutationTail;
    if (this.#closed) return [];
    return this.database.prepare(
      'SELECT * FROM finalization_inbox_v1 ORDER BY created_at, key',
    ).all().map(finalizationRecoveryRowToEntry);
  }

  transition(
    key: string,
    generation: number,
    state: 'SETTLED' | 'SUPERSEDED' | 'REJECTED' | 'UNSUPPORTED',
    lastError?: string,
  ): Promise<FinalizationRecoveryTransitionResult> {
    if (this.#closed || this.#closing) return Promise.resolve({ status: 'closed' });
    return this.mutate(() => this.transaction<FinalizationRecoveryTransitionResult>(() => {
      if (this.#closed) return { status: 'closed' };
      if (state === 'SETTLED') {
        const row = this.database.prepare('SELECT * FROM finalization_inbox_v1 WHERE key = ?').get(key);
        if (!row) return { status: 'stale' };
        const current = finalizationRecoveryRowToEntry(row);
        if (current.generation !== generation) return { status: 'stale' };
        if (current.state === 'RECEIVED' || current.state === 'REORGED') return { status: 'missing-evidence' };
        if (current.state !== 'VERIFIED') return { status: 'stale' };
      }
      const now = this.#policy.now();
      const result = this.database.prepare(`
        UPDATE finalization_inbox_v1
        SET state = ?,
            publisher_upgrade_pending = 0,
            attempt_count = CASE WHEN ? = 'SETTLED' THEN 0 ELSE attempt_count END,
            failure_signature = NULL,
            failure_streak = 0,
            last_error = ?,
            next_attempt_at = NULL,
            updated_at = ?
        WHERE key = ? AND generation = ?
          AND state IN ('RECEIVED','VERIFIED','REORGED')
      `).run(state, state, lastError ?? null, now, key, generation);
      pruneFinalizationRecoveryRowsWithinTransaction(this.database, this.#policy, now);
      return { status: result.changes > 0 ? 'changed' : 'stale' };
    }));
  }

  recordAttempt(
    key: string,
    generation: number,
    lastError?: string,
    policy: FinalizationRecoveryAttemptPolicy = { mode: 'ordinary' },
  ): Promise<FinalizationRecoveryAttemptResult> {
    if (this.#closed || this.#closing) return Promise.resolve({ status: 'closed' });
    return this.mutate(() => {
      if (this.#closed) return { status: 'closed' as const };
      const now = this.#policy.now();
      let outcome: FinalizationRecoveryAttemptResult = { status: 'stale' };
      this.transaction(() => {
        const row = this.database.prepare(
          'SELECT * FROM finalization_inbox_v1 WHERE key = ?',
        ).get(key);
        if (!row) return;
        const current = finalizationRecoveryRowToEntry(row);
        if (
          current.generation !== generation
          || !['RECEIVED', 'VERIFIED', 'REORGED', 'SETTLED'].includes(current.state)
        ) return;
        const update = planFinalizationRecoveryAttempt(current, lastError, policy, now);
        const result = this.database.prepare(`
          UPDATE finalization_inbox_v1
          SET attempt_count = ?,
              last_error = ?,
              failure_signature = ?,
              failure_streak = ?,
              next_attempt_at = ?,
              updated_at = ?
          WHERE key = ? AND generation = ?
            AND state IN ('RECEIVED','VERIFIED','REORGED','SETTLED')
        `).run(
          update.attemptCount,
          update.lastError,
          update.failureSignature,
          update.failureStreak,
          update.nextAttemptAt,
          now,
          key,
          generation,
        );
        if (result.changes === 0) return;
        const updated = this.database.prepare(
          'SELECT * FROM finalization_inbox_v1 WHERE key = ?',
        ).get(key);
        if (updated) {
          outcome = {
            status: 'updated',
            entry: finalizationRecoveryRowToEntry(updated),
          };
        }
      });
      return outcome;
    });
  }

  async health(): Promise<FinalizationRecoveryHealth> {
    if (this.#closing) {
      return {
        available: false,
        closed: false,
        degradedReason: 'closing',
        stateCounts: {},
        livePayloadBytes: 0,
        dueEntries: 0,
      };
    }
    await this.#mutationTail;
    if (this.#closed) {
      return {
        available: false,
        closed: true,
        degradedReason: 'closed',
        stateCounts: {},
        livePayloadBytes: 0,
        dueEntries: 0,
      };
    }
    const counts = this.database.prepare(
      'SELECT state, COUNT(*) AS count FROM finalization_inbox_v1 GROUP BY state',
    ).all();
    const stateCounts: Partial<Record<FinalizationRecoveryState, number>> = {};
    for (const row of counts) stateCounts[String(row.state) as FinalizationRecoveryState] = Number(row.count);
    const now = this.#policy.now();
    const due = this.database.prepare(`
      SELECT COUNT(*) AS count, MIN(created_at) AS oldest
      FROM finalization_inbox_v1
      WHERE ${DUE_FINALIZATION_SQL_PREDICATE}
    `).get(now) as { count: number | bigint; oldest: number | bigint | null };
    const capacity = readFinalizationRecoveryCapacity(this.database, this.#policy);
    const deferred = readFinalizationRecoveryDeferredCapacity(this.database);
    return {
      available: true,
      closed: false,
      ...finalizationRecoveryCapacityHealth(capacity),
      stateCounts,
      livePayloadBytes: capacity.livePayloadBytes,
      dueEntries: Number(due.count),
      deferredEntries: deferred.entries,
      deferredPayloadBytes: deferred.payloadBytes,
      ...(due.oldest === null
        ? {}
        : { oldestDueAgeMs: Math.max(0, now - Number(due.oldest)) }),
      ...(capacity.oldest === undefined
        ? {}
        : { oldestPendingAgeMs: Math.max(0, now - capacity.oldest) }),
      ...(deferred.oldest === undefined
        ? {}
        : { oldestDeferredAgeMs: Math.max(0, now - deferred.oldest) }),
    };
  }

  async close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    if (this.#closed) return;
    this.#closing = true;
    this.#closePromise = (async () => {
      await this.#mutationTail;
      try {
        this.database.exec('PRAGMA busy_timeout = 0');
        // Compaction is not a durability boundary: FULL commits make the WAL
        // recoverable. A live prepared statement can make checkpointing return
        // SQLITE_LOCKED, so connection close remains the mandatory boundary.
        try { this.database.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* retain WAL */ }
        this.database.close();
        this.#closed = true;
        fsyncFinalizationRecoveryDatabase(this.databasePath);
      } finally {
        this.#closing = false;
      }
    })();
    return this.#closePromise;
  }

  private mutate<T>(operation: () => T): Promise<T> {
    const run = this.#mutationTail.catch(() => undefined).then(operation);
    this.#mutationTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private transaction<T>(operation: () => T): T {
    let open = false;
    try {
      this.database.exec('BEGIN IMMEDIATE');
      open = true;
      const result = operation();
      this.database.exec('COMMIT');
      open = false;
      return result;
    } catch (error) {
      if (open) {
        try { this.database.exec('ROLLBACK'); } catch { /* retain transaction failure */ }
      }
      throw error;
    }
  }

  private prune(): void {
    const now = this.#policy.now();
    this.transaction(() => {
      pruneFinalizationRecoveryRowsWithinTransaction(this.database, this.#policy, now);
    });
  }

}

export async function openSqliteFinalizationRecoveryStore(
  dataDir: string,
  options: SqliteFinalizationRecoveryStoreOptions = {},
): Promise<SqliteFinalizationRecoveryStore> {
  return SqliteFinalizationRecoveryStore.open(dataDir, options);
}
