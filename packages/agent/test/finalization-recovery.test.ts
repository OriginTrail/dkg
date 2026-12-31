import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  decodeFinalizationMessage,
  encodeFinalizationMessage,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  rebuildMetrics,
  type FinalizationMessageMsg,
} from '@origintrail-official/dkg-core';
import {
  MockChainAdapter,
  type CanonicalFinalizationReceipt,
  type ChainAdapter,
} from '@origintrail-official/dkg-chain';
import { StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import {
  VerifiedGraphScopedFinalizationEvidenceCodec,
  parseGraphScopedFinalization,
  type VerifiedGraphScopedFinalizationEvidence,
} from '../src/finalization-graph-envelope.js';
import {
  FINALIZATION_RECOVERY_STABLE_FAILURE_RETRY_MS,
  FinalizationRecovery,
} from '../src/finalization-recovery.js';
import { FinalizationPublisherAuthorityObserver } from '../src/finalization-publisher-authority-observer.js';
import {
  openSqliteFinalizationRecoveryStore,
} from '../src/finalization-recovery-sqlite-store.js';
import type {
  FinalizationRecoveryEntry,
  FinalizationRecoveryStore,
} from '../src/finalization-recovery-store.js';

const CONTEXT_GRAPH = 'finalization-recovery-admission';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const PUBLISHER = '0x2222222222222222222222222222222222222222';
const UAL = `did:dkg:base:84532/${AUTHOR}/7`;
const PACKED_KA_ID = (BigInt(AUTHOR) << 96n) | 7n;
const BLOCK_HASH = `0x${'cd'.repeat(32)}`;

function message(overrides: Partial<FinalizationMessageMsg> = {}): FinalizationMessageMsg {
  return {
    ual: UAL,
    contextGraphId: CONTEXT_GRAPH,
    kcMerkleRoot: new Uint8Array(32),
    txHash: `0x${'ab'.repeat(32)}`,
    blockNumber: 123,
    batchId: PACKED_KA_ID,
    startKAId: PACKED_KA_ID,
    endKAId: PACKED_KA_ID,
    publisherAddress: PUBLISHER,
    rootEntities: [],
    timestampMs: Date.now(),
    operationId: 'recovery-admission-test',
    targetContextGraphId: '42',
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    assertionVersion: '1',
    publicTripleCount: 1,
    privateTripleCount: 0,
    ...overrides,
  };
}

function parsedMessage(overrides: Partial<FinalizationMessageMsg> = {}) {
  const parsed = parseGraphScopedFinalization(message(overrides), CONTEXT_GRAPH);
  if (!parsed.ok) throw new Error(`unexpected admission failure: ${parsed.reason}`);
  return parsed.value;
}

function confirmedReceipt(
  overrides: Partial<CanonicalFinalizationReceipt> = {},
): CanonicalFinalizationReceipt {
  return {
    txHash: message().txHash,
    blockNumber: 123,
    blockHash: BLOCK_HASH,
    txIndex: 4,
    merkleRoot: new Uint8Array(32),
    publisherAddress: PUBLISHER,
    authorAddress: AUTHOR,
    batchId: PACKED_KA_ID,
    kaId: PACKED_KA_ID,
    startKAId: PACKED_KA_ID,
    endKAId: PACKED_KA_ID,
    ...overrides,
  };
}

function recoveryChain(overrides: Partial<ChainAdapter> = {}): ChainAdapter {
  return {
    chainId: 'base:84532',
    getLatestMerkleRoot: async () => new Uint8Array(32),
    getMerkleRootCount: async () => 1n,
    getKAContextGraphId: async () => 42n,
    resolveCanonicalFinalizationReceipt: async () => ({
      status: 'confirmed',
      receipt: confirmedReceipt(),
    }),
    ...overrides,
  } as ChainAdapter;
}

function recoveryMaterializer() {
  return {
    prepare: async () => ({
      onChainContextGraphId: '42',
      localTopicOnChainContextGraphId: '42',
      publisherPeerId: '12D3KooWPublisher',
      access: { accessPolicy: 'public' as const, allowedPeers: [] },
    }),
    apply: async () => 'applied' as const,
    recoverVerifiedEvidence: async () => undefined,
    replayVerified: async () => 'promoted' as const,
    invalidateVerified: async () => 'invalidated' as const,
    resolveVerifiedMemoryCopy: async () => ({ kind: 'unmatched' }),
    isRetryableError: (error: unknown) => error instanceof StoreSchedulerBusyError,
  };
}

function verifiedEvidence(
  overrides: Partial<VerifiedGraphScopedFinalizationEvidence> = {},
): VerifiedGraphScopedFinalizationEvidence {
  return {
    assertionVersion: '1',
    publicTripleCount: 1,
    privateTripleCount: 0,
    publisherPeerId: '12D3KooWPublisher',
    publisherAddress: PUBLISHER,
    transactionHash: message().txHash,
    blockNumber: 123,
    blockHash: BLOCK_HASH,
    txIndex: 4,
    authorAddress: AUTHOR,
    accessPolicy: 'public',
    allowedPeers: [],
    ...overrides,
  };
}

function recoveryEntry(
  overrides: Partial<FinalizationRecoveryEntry> = {},
): FinalizationRecoveryEntry {
  const rawMessage = encodeFinalizationMessage(message());
  return {
    key: 'recovery-entry',
    state: 'REORGED',
    chainId: 'base:84532',
    contextGraphId: CONTEXT_GRAPH,
    publisherUpgradePending: false,
    ual: UAL,
    txHash: message().txHash,
    assertionVersion: '1',
    merkleRoot: `0x${'00'.repeat(32)}`,
    kaId: PACKED_KA_ID.toString(),
    batchId: PACKED_KA_ID.toString(),
    targetContextGraphId: '42',
    envelopeSha256: createHash('sha256').update(rawMessage).digest('hex'),
    rawMessage,
    generation: 0,
    attemptCount: 0,
    failureStreak: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('graph-scoped finalization recovery admission', () => {
  it('classifies receipt placement independently of the recovery generation', () => {
    const candidate = parsedMessage();
    const identity = (generation: number) => ({
      ual: UAL,
      kaId: PACKED_KA_ID.toString(),
      batchId: PACKED_KA_ID.toString(),
      merkleRoot: `0x${'00'.repeat(32)}`,
      targetContextGraphId: '42',
      generation,
    });
    const original = verifiedEvidence();
    const moved = verifiedEvidence({
      blockNumber: 124,
      blockHash: `0x${'ef'.repeat(32)}`,
      txIndex: 7,
    });

    expect(VerifiedGraphScopedFinalizationEvidenceCodec.classifyPlacement(
      original,
      candidate,
      identity(0),
    )).toBe('original');
    expect(VerifiedGraphScopedFinalizationEvidenceCodec.classifyPlacement(
      original,
      candidate,
      identity(9),
    )).toBe('original');
    expect(VerifiedGraphScopedFinalizationEvidenceCodec.classifyPlacement(
      moved,
      candidate,
      identity(0),
    )).toBe('canonical-moved');
    expect(VerifiedGraphScopedFinalizationEvidenceCodec.classifyPlacement(
      moved,
      candidate,
      identity(9),
    )).toBe('canonical-moved');
  });

  it('preserves boolean fallback behavior for callers using the original API', async () => {
    const recovery = new FinalizationRecovery(
      undefined,
      recoveryChain(),
      { info: () => {}, warn: () => {} },
      recoveryMaterializer(),
    );
    const processUnjournaled = vi.spyOn(recovery, 'processUnjournaled')
      .mockResolvedValue('applied');
    const input = {
      rawMessage: encodeFinalizationMessage(message()),
      contextGraphId: CONTEXT_GRAPH,
      sourcePeerId: '12D3KooWPublisher',
      candidate: parsedMessage(),
    };

    if (!await recovery.processLive(input)) {
      await recovery.processUnjournaled(input);
    }
    expect(processUnjournaled).toHaveBeenCalledOnce();
    expect(processUnjournaled).toHaveBeenCalledWith(input);
  });

  it('retries publisher authority on a promoted row and reports store refusal', async () => {
    const prepared = { publisherPeerId: '12D3KooWPublisher' };
    const promoted = recoveryEntry({
      key: 'promoted-entry',
      generation: 7,
    });
    const recordPendingTrustedPublisher = vi.fn(async () => false);
    const recordTrustedPublisher = vi.fn(async () => false);
    const get = vi.fn(async () => promoted);
    const warn = vi.fn();
    const observer = new FinalizationPublisherAuthorityObserver<void, typeof prepared>({
      maxFailedProbes: 4,
      prepare: async () => prepared,
      log: { info: vi.fn(), warn },
    });
    const store = {
      recordPendingTrustedPublisher,
      recordTrustedPublisher,
      get,
    };

    await expect(observer.observe({
      store,
      target: { kind: 'pending', key: 'promoted-entry', ual: UAL },
      sourcePeerId: prepared.publisherPeerId,
      prepareInput: undefined,
    })).resolves.toEqual({ prepared });

    expect(recordPendingTrustedPublisher).toHaveBeenCalledWith(
      'promoted-entry',
      prepared.publisherPeerId,
    );
    expect(get).toHaveBeenCalledWith('promoted-entry');
    expect(recordTrustedPublisher).toHaveBeenCalledWith(
      'promoted-entry',
      promoted.generation,
      prepared.publisherPeerId,
    );
    expect(warn).toHaveBeenCalledWith(
      `Finalization recovery inbox refused publisher authority for ${UAL}`,
    );
  });

  it('warns when the inbox refuses to settle an entry without verified evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settle-refusal-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      store = await openSqliteFinalizationRecoveryStore(directory);
      const warn = vi.fn();
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain(),
        { info: () => {}, warn },
        recoveryMaterializer(),
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      const [entry] = await store.list();
      expect(entry).toMatchObject({ state: 'RECEIVED' });
      expect(entry.verifiedEvidence).toBeUndefined();

      await expect(recovery.settleEntry(entry, 'applied')).resolves.toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`refused to settle ${entry.ual}`),
      );
    } finally {
      await store?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['advanced', 'closed'] as const)('does not diagnose missing evidence after %s settlement refusal', async mode => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settle-race-'));
    const store = await openSqliteFinalizationRecoveryStore(directory);
    try {
      const warn = vi.fn();
      const recovery = new FinalizationRecovery(store, recoveryChain(), { info: () => {}, warn }, recoveryMaterializer());
      await recovery.receive({ rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH, sourcePeerId: '12D3KooWPublisher', candidate: parsedMessage() });
      const [entry] = await store.list();
      if (mode === 'closed') await store.close();
      else {
        // A newer generation owns the durable entry; this stale caller cannot settle it.
        await expect(store.markReorged(entry.key, entry.generation, 'new canonical generation')).resolves.toBe(true);
      }
      await expect(recovery.settleEntry(entry, 'applied')).resolves.toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('preserves publisher authority when a trusted duplicate arrives while deferred', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-pending-publisher-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      store = await openSqliteFinalizationRecoveryStore(directory, { maxEntries: 1 });
      await store.receive({
        key: 'capacity-blocker',
        chainId: 'base:84532',
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWRelay',
        ual: `${UAL}-blocker`,
        txHash: `0x${'12'.repeat(32)}`,
        assertionVersion: '1',
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: '8',
        batchId: '8',
        targetContextGraphId: '42',
        rawMessage: Uint8Array.from([9]),
      });
      const preparedSources: Array<string | undefined> = [];
      let appliedAccess: { policy: string; peers: string[] } | undefined;
      let workspaceAvailable = false;
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain(),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          prepare: async (input) => {
            preparedSources.push(input.sourcePeerId);
            if (!workspaceAvailable) return undefined;
            return {
              onChainContextGraphId: '42',
              localTopicOnChainContextGraphId: '42',
              publisherPeerId: '12D3KooWPublisher',
              access: {
                accessPolicy: 'allowList' as const,
                allowedPeers: ['12D3KooWReader'],
              },
            };
          },
          apply: async ({ prepared }) => {
            appliedAccess = {
              policy: prepared.access.accessPolicy,
              peers: [...prepared.access.allowedPeers],
            };
            return 'applied' as const;
          },
        },
      );
      const baseInput = {
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        candidate: parsedMessage(),
      };

      await recovery.processLiveOutcome({
        ...baseInput,
        sourcePeerId: '12D3KooWRelay',
      });
      await recovery.processLiveOutcome({
        ...baseInput,
        sourcePeerId: '12D3KooWPublisher',
      });
      workspaceAvailable = true;
      await recovery.processLiveOutcome({
        ...baseInput,
        sourcePeerId: '12D3KooWPublisher',
      });
      await recovery.processLiveOutcome({
        ...baseInput,
        sourcePeerId: '12D3KooWLaterRelay',
      });
      expect(await store.health()).toMatchObject({ deferredEntries: 1 });

      await store.transition('capacity-blocker', 0, 'SUPERSEDED');
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      expect(preparedSources.at(-1)).toBe('12D3KooWPublisher');
      expect(appliedAccess).toEqual({
        policy: 'allowList',
        peers: ['12D3KooWReader'],
      });
      expect(await store.list()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          state: 'SETTLED',
          ual: UAL,
          sourcePeerId: '12D3KooWRelay',
          trustedPublisherPeerId: '12D3KooWPublisher',
        }),
      ]));
    } finally {
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('autonomously settles a durable RECEIVED entry without a chain-cursor replay', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-due-worker-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      let applyCalls = 0;
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain(),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          apply: async () => {
            applyCalls += 1;
            return 'applied' as const;
          },
        },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      expect(await store.list()).toMatchObject([{
        state: 'RECEIVED',
        attemptCount: 0,
      }]);

      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      expect(applyCalls).toBe(1);
      expect(await store.list()).toMatchObject([{
        state: 'SETTLED',
        attemptCount: 0,
      }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('backs off a busy due entry before the autonomous worker retries it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-due-backoff-'));
    try {
      let now = 1_000;
      let busy = true;
      const store = await openSqliteFinalizationRecoveryStore(directory, {
        now: () => now,
      });
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain(),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          apply: async () => {
            if (busy) {
              throw new StoreSchedulerBusyError(
                'queue_wait_timeout',
                'normal',
                'finalization-recovery-worker',
              );
            }
            return 'applied' as const;
          },
        },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      const [deferred] = await store.list();
      expect(deferred).toMatchObject({
        state: 'VERIFIED',
        attemptCount: 1,
        lastError: 'replay store scheduler remained busy',
      });
      expect(deferred.nextAttemptAt).toBe(2_000);
      await expect(recovery.processDueBatch(16)).resolves.toBe(0);

      busy = false;
      now = deferred.nextAttemptAt!;
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      expect(await store.list()).toMatchObject([{ state: 'SETTLED' }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps retrying a store-busy entry within a minute instead of parking it as stable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-busy-transient-'));
    try {
      let now = 1_000;
      let busy = true;
      const store = await openSqliteFinalizationRecoveryStore(directory, {
        now: () => now,
      });
      const throwIfBusy = () => {
        if (busy) {
          throw new StoreSchedulerBusyError(
            'queue_wait_timeout',
            'normal',
            'finalization-recovery-worker',
          );
        }
      };
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain(),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          // The first pass applies the received entry; later passes replay
          // the VERIFIED one. Both meet the same busy store.
          apply: async () => {
            throwIfBusy();
            return 'applied' as const;
          },
          replayVerified: async () => {
            throwIfBusy();
            return 'promoted' as const;
          },
        },
        { now: () => now },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      // Well past the stable-failure threshold: every busy pass schedules the
      // next attempt on the bounded backoff and leaves no failure streak.
      for (let pass = 1; pass <= 8; pass += 1) {
        await expect(recovery.processDueBatch(16)).resolves.toBe(1);
        const [entry] = await store.list();
        expect(entry).toMatchObject({
          state: 'VERIFIED',
          attemptCount: pass,
          failureStreak: 0,
          lastError: 'replay store scheduler remained busy',
        });
        expect(entry.failureSignature).toBeUndefined();
        expect(entry.nextAttemptAt! - now).toBeGreaterThan(0);
        expect(entry.nextAttemptAt! - now).toBeLessThanOrEqual(60_000);
        now = entry.nextAttemptAt!;
      }

      busy = false;
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      expect(await store.list()).toMatchObject([{ state: 'SETTLED' }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('parks a stable deferred failure while chain reconciliation can still wake it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-stable-failure-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      let now = 1_000;
      let repairReady = false;
      store = await openSqliteFinalizationRecoveryStore(directory, {
        now: () => now,
      });
      const makeRecovery = () => new FinalizationRecovery(
        store,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async () => repairReady
            ? { status: 'confirmed', receipt: confirmedReceipt() }
            : { status: 'pending' },
        }),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          apply: async () => repairReady ? 'applied' as const : 'deferred' as const,
          replayVerified: async () => repairReady ? 'promoted' as const : 'no-swm' as const,
        },
      );
      let recovery = makeRecovery();
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      // The first two identical worker outcomes use the ordinary exponential
      // delay. The third consecutive identical outcome enters the stable park.
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      let [entry] = await store.list();
      expect(entry).toMatchObject({
        attemptCount: 1,
        failureStreak: 1,
        lastError: 'canonical-receipt-pending',
      });
      await store.close();
      store = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
      recovery = makeRecovery();
      now = entry!.nextAttemptAt!;
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      [entry] = await store.list();
      now = entry!.nextAttemptAt!;
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      [entry] = await store.list();
      expect(entry).toMatchObject({
        attemptCount: 3,
        failureSignature: 'receipt-pending',
        failureStreak: 3,
        lastError: 'canonical-receipt-pending',
      });
      expect(entry!.nextAttemptAt).toBe(now + FINALIZATION_RECOVERY_STABLE_FAILURE_RETRY_MS);

      await expect(recovery.processDueBatch(16)).resolves.toBe(0);

      // An authoritative reconciliation is a state-change trigger and does
      // not wait for the autonomous retry deadline.
      repairReady = true;
      await expect(recovery.replayMatching({
        chainId: 'base:84532',
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toBe('recovered');
      expect(await store.list()).toMatchObject([{ state: 'SETTLED' }]);
      await store.close();
      store = undefined;
    } finally {
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('retries within a minute when reconciliation wakes a parked entry into a busy store', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-woken-busy-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      let now = 1_000;
      let receiptReady = false;
      let busy = false;
      store = await openSqliteFinalizationRecoveryStore(directory, {
        now: () => now,
      });
      const throwIfBusy = () => {
        if (busy) {
          throw new StoreSchedulerBusyError(
            'queue_wait_timeout',
            'normal',
            'finalization-recovery-worker',
          );
        }
      };
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async () => receiptReady
            ? { status: 'confirmed', receipt: confirmedReceipt() }
            : { status: 'pending' },
        }),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          apply: async () => {
            throwIfBusy();
            return receiptReady ? 'applied' as const : 'deferred' as const;
          },
          replayVerified: async () => {
            throwIfBusy();
            return receiptReady ? 'promoted' as const : 'no-swm' as const;
          },
        },
        { now: () => now },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      // Three pending receipts park the entry on the stable-failure delay.
      for (let pass = 1; pass <= 3; pass += 1) {
        await expect(recovery.processDueBatch(16)).resolves.toBe(1);
        const [entry] = await store.list();
        if (pass < 3) now = entry!.nextAttemptAt!;
      }
      let [entry] = await store.list();
      expect(entry).toMatchObject({ failureSignature: 'receipt-pending', failureStreak: 3 });
      expect(entry!.nextAttemptAt).toBe(now + FINALIZATION_RECOVERY_STABLE_FAILURE_RETRY_MS);

      // The receipt lands and reconciliation wakes the entry early, but the
      // store is busy. The next attempt must not wait out the old six hours.
      receiptReady = true;
      busy = true;
      await recovery.replayMatching({
        chainId: 'base:84532',
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      });
      [entry] = await store.list();
      expect(entry).toMatchObject({
        state: 'VERIFIED',
        lastError: 'replay store scheduler remained busy',
      });
      expect(entry!.nextAttemptAt! - now).toBeGreaterThan(0);
      expect(entry!.nextAttemptAt! - now).toBeLessThanOrEqual(60_000);

      busy = false;
      now = entry!.nextAttemptAt!;
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      expect(await store.list()).toMatchObject([{ state: 'SETTLED' }]);
      await store.close();
      store = undefined;
    } finally {
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('resets the stable streak when recovery advances to a different stage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-stage-progress-'));
    try {
      let now = 1_000;
      let receiptPending = true;
      const store = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async () => {
            return receiptPending
              ? { status: 'pending' as const }
              : { status: 'confirmed' as const, receipt: confirmedReceipt() };
          },
        }),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          apply: async () => 'deferred' as const,
        },
        { now: () => now },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      await recovery.processDueBatch(16);
      let [entry] = await store.list();
      expect(entry).toMatchObject({ failureSignature: 'receipt-pending', failureStreak: 1 });
      now = entry!.nextAttemptAt!;
      await recovery.processDueBatch(16);
      [entry] = await store.list();
      expect(entry).toMatchObject({ failureSignature: 'receipt-pending', failureStreak: 2 });

      now = entry!.nextAttemptAt!;
      receiptPending = false;
      await recovery.processDueBatch(16);
      [entry] = await store.list();
      expect(entry).toMatchObject({
        state: 'VERIFIED',
        failureSignature: 'apply-deferred',
        failureStreak: 1,
      });
      expect(entry!.nextAttemptAt).toBeLessThan(
        now + FINALIZATION_RECOVERY_STABLE_FAILURE_RETRY_MS,
      );
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('caps a stable retry at the live deadline and rejects it there', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-stable-expiry-'));
    try {
      let now = 1_000;
      const store = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
      const liveRetryWindowMs = 5_000;
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async () => ({ status: 'pending' }),
        }),
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
        { now: () => now, liveRetryWindowMs },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(recovery.processDueBatch(16)).resolves.toBe(1);
        const [entry] = await store.list();
        now = entry!.nextAttemptAt!;
      }
      const [parked] = await store.list();
      expect(parked).toMatchObject({ attemptCount: 3, failureStreak: 3 });
      expect(parked!.nextAttemptAt).toBe(parked!.createdAt + liveRetryWindowMs);

      now = parked!.nextAttemptAt!;
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      expect(await store.list()).toMatchObject([{
        state: 'REJECTED',
        attemptCount: 3,
      }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('settles an entry moved to the deferred spool for a rejected arrival without chain reconciliation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-displaced-'));
    try {
      let now = 1_000;
      let workspaceReady = false;
      const store = await openSqliteFinalizationRecoveryStore(directory, {
        maxPerPeer: 1,
        now: () => now,
      });
      const materializer = recoveryMaterializer();
      // The adapter cannot count or list Context Graph KCs, so chain
      // reconciliation has nothing to repair the entry with.
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain(),
        { info: () => {}, warn: () => {} },
        {
          ...materializer,
          prepare: async () => workspaceReady ? materializer.prepare() : undefined,
        },
        { now: () => now },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await expect(recovery.processDueBatch(16)).resolves.toBe(1);
        const [entry] = await store.list();
        expect(entry).toMatchObject({
          state: 'RECEIVED',
          failureSignature: 'workspace-unavailable',
          failureStreak: attempt,
        });
        if (attempt < 3) now = entry!.nextAttemptAt!;
      }
      now += 5 * 60_000;

      // A new finalization from the same publisher takes the entry's slot and
      // then fails verification.
      await expect(store.receive({
        key: 'arrival',
        chainId: 'base:84532',
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        ual: `${UAL}-arrival`,
        txHash: `0x${'12'.repeat(32)}`,
        assertionVersion: '1',
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: '8',
        batchId: '8',
        targetContextGraphId: '42',
        rawMessage: Uint8Array.from([9]),
      })).resolves.toMatchObject({ status: 'inserted' });
      expect(await store.health()).toMatchObject({ deferredEntries: 1 });
      await store.transition('arrival', 0, 'REJECTED', 'canonical receipt not found');

      workspaceReady = true;
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      expect(await store.list()).toEqual(expect.arrayContaining([
        expect.objectContaining({ ual: UAL, state: 'SETTLED' }),
      ]));
      expect(await store.health()).toMatchObject({ deferredEntries: 0 });
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('continues a due batch after one entry throws and backs off the failed row', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-due-poison-'));
    try {
      let now = 1_000;
      const secondTxHash = `0x${'bc'.repeat(32)}`;
      const store = await openSqliteFinalizationRecoveryStore(directory, {
        now: () => now,
      });
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async (txHash) => ({
            status: 'confirmed',
            receipt: confirmedReceipt({ txHash }),
          }),
        }),
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message({ txHash: secondTxHash })),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage({ txHash: secondTxHash }),
      });
      const originalReplayDueEntry = recovery.replayDueEntry.bind(recovery);
      const replayDueEntry = vi.spyOn(recovery, 'replayDueEntry');
      replayDueEntry
        .mockRejectedValueOnce(new Error('poison replay'))
        .mockImplementation(originalReplayDueEntry);

      await expect(recovery.processDueBatch(16)).resolves.toBe(2);
      expect(replayDueEntry).toHaveBeenCalledTimes(2);
      expect(await store.list()).toMatchObject([
        {
          state: 'RECEIVED',
          attemptCount: 1,
          lastError: 'background replay failed: poison replay',
          nextAttemptAt: 2_000,
        },
        {
          state: 'SETTLED',
          txHash: secondTxHash,
        },
      ]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('emits deferred admission and due metrics even when the due-inbox read fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-due-metrics-'));
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const meterProvider = new MeterProvider({
      readers: [
        new PeriodicExportingMetricReader({
          exporter,
          exportIntervalMillis: 60_000,
        }),
      ],
    });
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    metrics.disable();
    expect(metrics.setGlobalMeterProvider(meterProvider)).toBe(true);
    rebuildMetrics();
    try {
      store = await openSqliteFinalizationRecoveryStore(directory, { maxEntries: 1 });
      const warn = vi.fn();
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain(),
        { info: () => {}, warn },
        recoveryMaterializer(),
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      const deferredTxHash = `0x${'bc'.repeat(32)}`;
      await expect(recovery.receive({
        rawMessage: encodeFinalizationMessage(message({ txHash: deferredTxHash })),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage({ txHash: deferredTxHash }),
      })).resolves.toBeUndefined();
      vi.spyOn(store, 'listDue').mockRejectedValueOnce(
        new Error('sqlite due read unavailable'),
      );

      await expect(recovery.processDueBatch(16)).resolves.toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('due-inbox read failed'),
      );
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('metrics snapshot failed'),
      );
      await meterProvider.forceFlush();
      const datapoints: Array<{
        name: string;
        value: number;
        attributes: Record<string, unknown>;
      }> = [];
      for (const resourceMetrics of exporter.getMetrics()) {
        for (const scopeMetrics of resourceMetrics.scopeMetrics) {
          for (const metric of scopeMetrics.metrics) {
            for (const point of metric.dataPoints) {
              if (typeof point.value === 'number') {
                datapoints.push({
                  name: metric.descriptor.name,
                  value: point.value,
                  attributes: point.attributes,
                });
              }
            }
          }
        }
      }
      expect(datapoints).toContainEqual(expect.objectContaining({
        name: 'dkg.finalization_recovery.admission_total',
        value: 1,
        attributes: { outcome: 'deferred' },
      }));
      expect(datapoints).toContainEqual(expect.objectContaining({
        name: 'dkg.finalization_recovery.due_entries',
        value: 1,
      }));
      expect(datapoints.some(
        (point) => point.name === 'dkg.finalization_recovery.oldest_due_age_ms',
      )).toBe(true);
      expect(datapoints).toContainEqual(expect.objectContaining({
        name: 'dkg.finalization_recovery.deferred_entries',
        value: 1,
      }));
    } finally {
      await store?.close().catch(() => {});
      await meterProvider.shutdown().catch(() => {});
      metrics.disable();
      rebuildMetrics();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('autonomously applies a pending SETTLED publisher upgrade after restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settled-upgrade-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      const chain = recoveryChain();
      store = await openSqliteFinalizationRecoveryStore(directory);
      const initialRecovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      await initialRecovery.processLive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWRelay',
        candidate: parsedMessage(),
      });
      const [settled] = await store.list();
      expect(settled).toMatchObject({
        state: 'SETTLED',
        generation: 0,
        publisherUpgradePending: false,
      });
      await expect(store.recordSettledPublisherUpgrade(
        settled!.key,
        settled!.generation,
        '12D3KooWPublisher',
      )).resolves.toMatchObject({ status: 'recorded' });
      expect(await store.listDue(16)).toMatchObject([{
        state: 'SETTLED',
        publisherUpgradePending: true,
      }]);

      await store.close();
      store = await openSqliteFinalizationRecoveryStore(directory);
      let upgradeApplyCalls = 0;
      const restartedRecovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          prepare: async () => ({
            onChainContextGraphId: '42',
            localTopicOnChainContextGraphId: '42',
            publisherPeerId: '12D3KooWPublisher',
            access: {
              accessPolicy: 'allowList' as const,
              allowedPeers: ['12D3KooWReader'],
            },
          }),
          apply: async () => {
            upgradeApplyCalls += 1;
            return 'applied' as const;
          },
        },
      );

      await expect(restartedRecovery.processDueBatch(16)).resolves.toBe(1);
      expect(upgradeApplyCalls).toBe(1);
      expect(await store.list()).toMatchObject([{
        state: 'SETTLED',
        generation: 1,
        publisherUpgradePending: false,
        trustedPublisherPeerId: '12D3KooWPublisher',
      }]);
    } finally {
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a VERIFIED poison entry only after count and age budgets expire', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-due-exhausted-'));
    try {
      let now = 1_000;
      let applyCalls = 0;
      const store = await openSqliteFinalizationRecoveryStore(directory, {
        maxEntries: 1,
        now: () => now,
      });
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain(),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          apply: async () => {
            applyCalls += 1;
            throw new StoreSchedulerBusyError(
              'queue_wait_timeout',
              'normal',
              'finalization-recovery-worker',
            );
          },
          replayVerified: async () => {
            throw new StoreSchedulerBusyError(
              'queue_wait_timeout',
              'normal',
              'finalization-recovery-worker',
            );
          },
        },
        {
          liveRetryLimit: 2,
          liveRetryWindowMs: 10_000,
          now: () => now,
        },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      await recovery.processDueBatch(16);
      let [entry] = await store.list();
      expect(entry).toMatchObject({ state: 'VERIFIED', attemptCount: 1 });
      now = entry!.nextAttemptAt!;
      await recovery.processDueBatch(16);
      [entry] = await store.list();
      expect(entry).toMatchObject({ state: 'VERIFIED', attemptCount: 2 });
      now = entry!.nextAttemptAt!;

      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      [entry] = await store.list();
      expect(entry).toMatchObject({ state: 'VERIFIED', attemptCount: 3 });

      now = entry!.createdAt + 10_000;
      await expect(recovery.processDueBatch(16)).resolves.toBe(1);
      expect(await store.list()).toMatchObject([{
        state: 'REJECTED',
        attemptCount: 3,
        lastError: 'autonomous retry budget exhausted after 3 attempts over 10000ms',
      }]);
      await expect(recovery.processLiveOutcome({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      })).resolves.toEqual({ status: 'handled' });
      expect(applyCalls).toBe(1);
      expect(await store.list()).toMatchObject([{
        state: 'REJECTED',
        attemptCount: 3,
      }]);
      await expect(store.receive({
        key: 'replacement',
        chainId: 'base:84532',
        contextGraphId: CONTEXT_GRAPH,
        ual: UAL,
        txHash: `0x${'ef'.repeat(32)}`,
        assertionVersion: '1',
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
        batchId: PACKED_KA_ID.toString(),
        rawMessage: encodeFinalizationMessage(message({
          txHash: `0x${'ef'.repeat(32)}`,
        })),
      })).resolves.toMatchObject({ status: 'inserted' });
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('serializes live and autonomous materialization for the same inbox key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-entry-lock-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      let releaseApply: (() => void) | undefined;
      const applyGate = new Promise<void>((resolve) => {
        releaseApply = resolve;
      });
      let applyCalls = 0;
      let replayVerifiedCalls = 0;
      let concurrentMaterializations = 0;
      let maximumConcurrentMaterializations = 0;
      const enterMaterializationSection = async (): Promise<void> => {
        concurrentMaterializations += 1;
        maximumConcurrentMaterializations = Math.max(
          maximumConcurrentMaterializations,
          concurrentMaterializations,
        );
        await applyGate;
        concurrentMaterializations -= 1;
      };
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain(),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          apply: async () => {
            applyCalls += 1;
            await enterMaterializationSection();
            return 'applied' as const;
          },
          replayVerified: async () => {
            replayVerifiedCalls += 1;
            await enterMaterializationSection();
            return 'promoted' as const;
          },
        },
      );
      const input = {
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      };
      await recovery.receive(input);

      const live = recovery.processLive(input);
      const worker = recovery.processDueBatch(16);
      await vi.waitFor(() => expect(applyCalls).toBe(1));
      releaseApply?.();
      await Promise.all([live, worker]);

      expect(maximumConcurrentMaterializations).toBe(1);
      expect(applyCalls).toBe(1);
      expect(replayVerifiedCalls).toBe(1);
      expect(await store.list()).toMatchObject([{ state: 'SETTLED' }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not let duplicate live gossip bypass a live-entry retry deadline', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-live-backoff-'));
    try {
      let now = 1_000;
      let receiptCalls = 0;
      let prepareCalls = 0;
      const store = await openSqliteFinalizationRecoveryStore(directory, {
        now: () => now,
      });
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async () => {
            receiptCalls += 1;
            return { status: 'pending' };
          },
        }),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          prepare: async () => {
            prepareCalls += 1;
            return recoveryMaterializer().prepare();
          },
        },
        {
          liveRetryLimit: 1,
          liveRetryWindowMs: 10_000,
          now: () => now,
        },
      );
      const input = {
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      };

      await recovery.receive(input);
      await recovery.processDueBatch(16);
      const [deferred] = await store.list();
      expect(deferred).toMatchObject({
        state: 'RECEIVED',
        attemptCount: 1,
        nextAttemptAt: 2_000,
      });
      await recovery.processLive(input);
      expect(receiptCalls).toBe(1);
      expect(prepareCalls).toBe(1);
      expect(await store.list()).toMatchObject([{
        attemptCount: 1,
        nextAttemptAt: 2_000,
      }]);

      now = 2_000;
      await recovery.processDueBatch(16);
      expect(receiptCalls).toBe(2);
      expect(prepareCalls).toBe(2);
      expect(await store.list()).toMatchObject([{
        state: 'RECEIVED',
        attemptCount: 2,
      }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('bounds parked alternate-relay probes while recording the publisher immediately', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-authority-probes-'));
    try {
      let now = 1_000;
      let receiptCalls = 0;
      const preparedSources: Array<string | undefined> = [];
      const store = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async () => {
            receiptCalls += 1;
            return { status: 'pending' };
          },
        }),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          prepare: async (input) => {
            preparedSources.push(input.sourcePeerId);
            return recoveryMaterializer().prepare();
          },
        },
        { now: () => now },
      );
      const baseInput = {
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        candidate: parsedMessage(),
      };

      await recovery.processLive({ ...baseInput, sourcePeerId: '12D3KooWRelayA' });
      for (let duplicate = 0; duplicate < 5; duplicate += 1) {
        await recovery.processLive({ ...baseInput, sourcePeerId: '12D3KooWRelayB' });
      }
      expect(preparedSources).toEqual(['12D3KooWRelayA', '12D3KooWRelayB']);
      expect(receiptCalls).toBe(1);

      // A and B plus 4,095 new relay identities exceed the production 4,096
      // bound. The oldest failed identity (A) must then be probed again.
      for (let relay = 0; relay < 4_095; relay += 1) {
        await recovery.processLive({
          ...baseInput,
          sourcePeerId: `12D3KooWRelay-${relay}`,
        });
      }
      await recovery.processLive({ ...baseInput, sourcePeerId: '12D3KooWRelayA' });
      expect(preparedSources).toHaveLength(4_098);
      expect(preparedSources.at(-1)).toBe('12D3KooWRelayA');

      await recovery.processLive({ ...baseInput, sourcePeerId: '12D3KooWPublisher' });
      expect(preparedSources.at(-1)).toBe('12D3KooWPublisher');
      expect(await store.list()).toMatchObject([{
        trustedPublisherPeerId: '12D3KooWPublisher',
        attemptCount: 1,
      }]);
      expect(receiptCalls).toBe(1);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('lets chain reconciliation recover an entry before its worker deadline', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-reconcile-deadline-'));
    try {
      let now = 1_000;
      const store = await openSqliteFinalizationRecoveryStore(directory, {
        now: () => now,
      });
      const chain = recoveryChain();
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      const entry = await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      await store.recordAttempt(entry!.key, entry!.generation, 'worker busy', {
        mode: 'ordinary', retryDelayMs: 60_000,
      });

      await expect(recovery.replayMatching({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toBe('recovered');
      expect(await store.list()).toMatchObject([{ state: 'SETTLED' }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('settles a RECEIVED entry from independently verified materialized evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-recover-vm-evidence-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      const prepare = vi.fn(async () => undefined);
      const recoverVerifiedEvidence = vi.fn(async () => verifiedEvidence());
      const replayVerified = vi.fn(async () => 'already-confirmed' as const);
      const chain = recoveryChain();
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          prepare,
          recoverVerifiedEvidence,
          replayVerified,
        },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      await expect(recovery.replayMatching({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toBe('recovered');

      expect(recoverVerifiedEvidence).toHaveBeenCalledOnce();
      expect(replayVerified).toHaveBeenCalledOnce();
      expect(prepare).not.toHaveBeenCalled();
      expect(await store.list()).toMatchObject([{
        state: 'SETTLED',
        verifiedEvidence: {
          transactionHash: message().txHash,
          publisherAddress: PUBLISHER,
        },
      }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('records moved-receipt retry backoff on the committed generation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-recover-moved-retry-'));
    try {
      const now = 1_000;
      const store = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
      const movedEvidence = verifiedEvidence({
        blockNumber: 124,
        blockHash: `0x${'ef'.repeat(32)}`,
        txIndex: 7,
      });
      const recoverVerifiedEvidence = vi.fn(async () => movedEvidence);
      const replayVerified = vi.fn(async () => {
        throw new StoreSchedulerBusyError(
          'queue_wait_timeout',
          'normal',
          'finalization-recovery-worker',
        );
      });
      const chain = recoveryChain({
        resolveCanonicalFinalizationReceipt: async () => ({
          status: 'confirmed',
          receipt: confirmedReceipt({
            blockNumber: movedEvidence.blockNumber,
            blockHash: movedEvidence.blockHash,
            txIndex: movedEvidence.txIndex,
          }),
        }),
      });
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          recoverVerifiedEvidence,
          replayVerified,
        },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      const replay = {
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      };

      await expect(recovery.replayMatching(
        replay,
        { persistDeferredBackoff: true },
      )).resolves.toBe('retry-pending');
      expect(await store.list()).toMatchObject([{
        state: 'VERIFIED',
        generation: 1,
        attemptCount: 1,
        nextAttemptAt: expect.any(Number),
        verifiedEvidence: {
          blockNumber: 124,
          blockHash: `0x${'ef'.repeat(32)}`,
          txIndex: 7,
        },
      }]);
      const [deferred] = await store.list();
      expect(deferred!.nextAttemptAt).toBeGreaterThan(now);

      await expect(recovery.replayMatching(
        replay,
        { persistDeferredBackoff: true },
      )).resolves.toBe('retry-pending');
      expect(recoverVerifiedEvidence).toHaveBeenCalledOnce();
      expect(replayVerified).toHaveBeenCalledOnce();
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('leaves no intermediate REORGED state when a moved receipt cannot be committed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-recover-commit-failed-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      const commitVerifiedEvidence = vi.fn(async () => ({ status: 'closed' as const }));
      const markReorged = vi.fn(store.markReorged.bind(store));
      const refusingStore = new Proxy(store, {
        get(target, property) {
          if (property === 'commitVerifiedEvidence') return commitVerifiedEvidence;
          if (property === 'markReorged') return markReorged;
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FinalizationRecoveryStore;
      const prepare = vi.fn(recoveryMaterializer().prepare);
      const apply = vi.fn(async () => 'applied' as const);
      const recoverVerifiedEvidence = vi.fn(async () => verifiedEvidence({
        blockNumber: 124,
        blockHash: `0x${'ef'.repeat(32)}`,
        txIndex: 7,
      }));
      const replayVerified = vi.fn(async () => 'already-confirmed' as const);
      const chain = recoveryChain();
      const recovery = new FinalizationRecovery(
        refusingStore,
        chain,
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          prepare,
          apply,
          recoverVerifiedEvidence,
          replayVerified,
        },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      await expect(recovery.replayMatching({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toBe('none');

      expect(recoverVerifiedEvidence).toHaveBeenCalledOnce();
      expect(commitVerifiedEvidence).toHaveBeenCalledTimes(2);
      expect(commitVerifiedEvidence).toHaveBeenCalledWith(
        expect.any(String),
        0,
        expect.objectContaining({ placement: 'canonical-moved' }),
      );
      expect(commitVerifiedEvidence).toHaveBeenCalledWith(
        expect.any(String),
        0,
        expect.objectContaining({ placement: 'original' }),
      );
      expect(markReorged).not.toHaveBeenCalled();
      expect(prepare).toHaveBeenCalledOnce();
      expect(apply).not.toHaveBeenCalled();
      expect(replayVerified).not.toHaveBeenCalled();
      const [entry] = await store.list();
      expect(entry).toMatchObject({
        state: 'RECEIVED',
        generation: 0,
        attemptCount: 1,
      });
      expect(entry?.verifiedEvidence).toBeUndefined();
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves normal replay when evidence recovery is unavailable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-recover-noop-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      const recoverVerifiedEvidence = vi.fn(async () => undefined);
      const prepare = vi.fn(recoveryMaterializer().prepare);
      const apply = vi.fn(async () => 'applied' as const);
      const replayVerified = vi.fn(async () => 'already-confirmed' as const);
      const chain = recoveryChain();
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          prepare,
          apply,
          recoverVerifiedEvidence,
          replayVerified,
        },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      await expect(recovery.replayMatching({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toBe('recovered');

      expect(recoverVerifiedEvidence).toHaveBeenCalledOnce();
      expect(prepare).toHaveBeenCalledOnce();
      expect(apply).toHaveBeenCalledOnce();
      expect(replayVerified).not.toHaveBeenCalled();
      expect(await store.list()).toMatchObject([{ state: 'SETTLED' }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps a RECEIVED entry when recovered evidence does not match its envelope', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-reject-vm-evidence-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      const prepare = vi.fn(async () => undefined);
      const replayVerified = vi.fn(async () => 'already-confirmed' as const);
      const warn = vi.fn();
      const chain = recoveryChain();
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn },
        {
          ...recoveryMaterializer(),
          prepare,
          recoverVerifiedEvidence: async () => verifiedEvidence({
            transactionHash: `0x${'ff'.repeat(32)}`,
          }),
          replayVerified,
        },
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      await expect(recovery.replayMatching({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toBe('none');

      expect(prepare).toHaveBeenCalledOnce();
      expect(replayVerified).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(
        'ignored recovered evidence that does not match its envelope',
      ));
      expect(await store.list()).toMatchObject([{ state: 'RECEIVED' }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('returns a typed parsed envelope for a valid singleton finalization', () => {
    expect(parseGraphScopedFinalization(message(), CONTEXT_GRAPH)).toMatchObject({
      ok: true,
      value: {
        assertionVersion: '1',
        kaId: PACKED_KA_ID,
        publicTripleCount: 1,
      },
    });
  });

  it('names invalid identity and access-envelope rejection reasons', () => {
    expect(parseGraphScopedFinalization(
      message({ ual: 'not-a-canonical-ual' }),
      CONTEXT_GRAPH,
    )).toEqual({ ok: false, reason: 'invalid-identity' });
    expect(parseGraphScopedFinalization(message({
      accessPolicy: 'allowList',
      allowedPeers: ['12D3KooWReader', '12D3KooWReader'],
    }), CONTEXT_GRAPH)).toEqual({ ok: false, reason: 'invalid-allowed-peers' });
  });

  it('canonicalizes typed graph IDs while preserving exact durable wire evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-canonical-cg-id-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      let pending = true;
      const noncanonicalMessage = message({
        targetContextGraphId: '042',
        timestampMs: 1,
      });
      const noncanonicalRaw = encodeFinalizationMessage(noncanonicalMessage);
      const extendedRaw = Uint8Array.from([
        ...noncanonicalRaw,
        0xa0, 0x06, 0x01,
      ]);
      const canonicalMessage = {
        ...noncanonicalMessage,
        targetContextGraphId: '42',
      };
      const canonicalRaw = encodeFinalizationMessage(canonicalMessage);
      const chain = recoveryChain({
        resolveCanonicalFinalizationReceipt: async () => pending
          ? { status: 'pending' as const }
          : { status: 'confirmed' as const, receipt: confirmedReceipt() },
      });
      store = await openSqliteFinalizationRecoveryStore(directory);
      let recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      const noncanonical = parseGraphScopedFinalization(
        noncanonicalMessage,
        CONTEXT_GRAPH,
      );
      const canonical = parseGraphScopedFinalization(
        canonicalMessage,
        CONTEXT_GRAPH,
      );
      const extended = parseGraphScopedFinalization(
        decodeFinalizationMessage(extendedRaw),
        CONTEXT_GRAPH,
      );
      if (!noncanonical.ok || !canonical.ok || !extended.ok) {
        throw new Error('expected canonicalizable graph-scoped messages');
      }
      expect(noncanonical.value.msg.targetContextGraphId).toBe('42');
      expect(extended.value.msg.targetContextGraphId).toBe('42');

      await recovery.processLive({
        rawMessage: noncanonicalRaw,
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: noncanonical.value,
      });
      await expect(recovery.receive({
        rawMessage: extendedRaw,
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: extended.value,
      })).resolves.toBeUndefined();
      await expect(recovery.receive({
        rawMessage: canonicalRaw,
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: canonical.value,
      })).resolves.toBeUndefined();
      const [deferred] = await store.list();
      expect(deferred).toMatchObject({
        state: 'RECEIVED',
        targetContextGraphId: '42',
      });
      expect(
        Buffer.from(deferred!.rawMessage).equals(Buffer.from(noncanonicalRaw)),
      ).toBe(true);
      expect(deferred!.envelopeSha256).toBe(
        createHash('sha256').update(noncanonicalRaw).digest('hex'),
      );
      expect(
        decodeFinalizationMessage(deferred!.rawMessage).targetContextGraphId,
      ).toBe('042');

      await store.close();
      store = await openSqliteFinalizationRecoveryStore(directory);
      pending = false;
      recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      await expect(recovery.replayMatching({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toBe('recovered');
      expect(await store.list()).toMatchObject([{
        state: 'SETTLED',
        targetContextGraphId: '42',
      }]);
    } finally {
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('persists RECEIVED before a store-heavy operation can fail', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-recovery-wiring-'));
    let agent: DKGAgent | undefined;
    let releaseWorkerStop: (() => void) | undefined;
    try {
      agent = await DKGAgent.create({
        name: 'FinalizationRecoveryWiringBot',
        dataDir: directory,
        listenHost: '127.0.0.1',
        chainAdapter: new MockChainAdapter(),
      });
      const preStartHandler = agent.getOrCreateFinalizationHandler();
      const startWorker = vi.spyOn(preStartHandler, 'startRecoveryWorker');
      const stopWorker = vi.spyOn(preStartHandler, 'stopRecoveryWorker');
      await agent.start();
      expect(startWorker).toHaveBeenCalledTimes(1);
      expect(agent.getOrCreateFinalizationHandler()).toBe(preStartHandler);
      const originalQuery = agent.store.query.bind(agent.store);
      agent.store.query = async () => {
        throw new StoreSchedulerBusyError(
          'queue_wait_timeout',
          'normal',
          'finalization-runtime-wiring.query',
        );
      };
      try {
        await preStartHandler.handleFinalizationMessage(
          encodeFinalizationMessage(message()),
          CONTEXT_GRAPH,
          '12D3KooWPublisher',
        );
      } finally {
        agent.store.query = originalQuery;
      }
      expect(await agent.getFinalizationRecoveryHealth()).toMatchObject({
        available: true,
        stateCounts: { RECEIVED: 1 },
      });
      const workerStopGate = new Promise<void>((resolve) => {
        releaseWorkerStop = resolve;
      });
      stopWorker.mockImplementationOnce(() => workerStopGate);
      const nextTeardown = vi.spyOn(
        (agent as unknown as { rfc64CatalogRuntimeV1: { close(): Promise<void> } })
          .rfc64CatalogRuntimeV1,
        'close',
      );
      const stopping = agent.stop();
      await vi.waitFor(() => expect(stopWorker).toHaveBeenCalledTimes(1));
      expect(nextTeardown).not.toHaveBeenCalled();
      releaseWorkerStop();
      await stopping;
      expect(nextTeardown).toHaveBeenCalled();
      expect(agent.getOrCreateFinalizationHandler()).toBe(preStartHandler);
      expect(await agent.getFinalizationRecoveryHealth()).toMatchObject({
        available: false,
        ready: false,
        degradedReason: 'not-configured',
      });
    } finally {
      releaseWorkerStop?.();
      await agent?.stop().catch(() => {});
      await agent?.store.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('selects only chain-current entries and marks a newer assertion SUPERSEDED', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-recovery-select-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      let rootCount = 1n;
      const chainReads = { root: 0, count: 0, binding: 0 };
      const chain = recoveryChain({
        getLatestMerkleRoot: async () => {
          chainReads.root += 1;
          return new Uint8Array(32);
        },
        getMerkleRootCount: async () => {
          chainReads.count += 1;
          return rootCount;
        },
        getKAContextGraphId: async () => {
          chainReads.binding += 1;
          return 42n;
        },
      });
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      const entry = await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      expect(entry?.state).toBe('RECEIVED');
      const secondTxHash = `0x${'bc'.repeat(32)}`;
      const secondEntry = await recovery.receive({
        rawMessage: encodeFinalizationMessage(message({ txHash: secondTxHash })),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage({ txHash: secondTxHash }),
      });
      expect(secondEntry?.state).toBe('RECEIVED');
      await expect(recovery.matchingEntries({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toHaveLength(2);
      expect(chainReads).toEqual({ root: 1, count: 1, binding: 1 });

      rootCount = 2n;
      await expect(recovery.matchingEntries({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toEqual([]);
      expect(await store.list()).toMatchObject([
        { state: 'SUPERSEDED' },
        { state: 'SUPERSEDED' },
      ]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps recovery replay on live root/count and KA binding reads', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-recovery-snapshot-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      const getLatestMerkleRoot = vi.fn(async () => new Uint8Array(32));
      const getMerkleRootCount = vi.fn(async () => 1n);
      const getKAContextGraphId = vi.fn(async () => 42n);
      const chain = recoveryChain({
        getLatestMerkleRoot,
        getMerkleRootCount,
        getKAContextGraphId,
      });
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      await expect(recovery.matchingEntries({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toHaveLength(1);

      expect(getLatestMerkleRoot).toHaveBeenCalledOnce();
      expect(getMerkleRootCount).toHaveBeenCalledOnce();
      expect(getKAContextGraphId).toHaveBeenCalledOnce();
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('distinguishes reorged block placement from permanent receipt content mismatch', async () => {
    const resolve = async (
      receipt: CanonicalFinalizationReceipt,
      expectation?: unknown,
    ) => {
      const recovery = new FinalizationRecovery(
        undefined,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async () => ({
            status: 'confirmed',
            receipt,
          }),
        }),
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      return expectation === undefined
        ? recovery.resolveCanonicalReceipt(parsedMessage())
        : recovery.resolveCanonicalReceipt(parsedMessage(), expectation as never);
    };

    await expect(resolve(confirmedReceipt({ blockNumber: 124 })))
      .resolves.toEqual({ status: 'reorged' });
    await expect(resolve(
      confirmedReceipt({ blockNumber: 124 }),
      {
        kind: 'persisted',
        evidence: verifiedEvidence(),
        placement: 'invalid-at-runtime',
      },
    )).resolves.toEqual({ status: 'reorged' });
    await expect(resolve(confirmedReceipt({
      merkleRoot: Uint8Array.from({ length: 32 }, () => 1),
    }))).resolves.toEqual({ status: 'rejected' });
  });

  it.each([
    ['a later block', 124],
    ['a same-height replacement block', 123],
  ] as const)(
    'revalidates SETTLED provenance when the same transaction moves to %s',
    async (_case, replacementBlockNumber) => {
      const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settled-reorg-'));
      let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
      try {
        store = await openSqliteFinalizationRecoveryStore(directory);
        const replacementBlockHash = `0x${'ef'.repeat(32)}`;
        let phase: 'block-a' | 'block-b' = 'block-a';
        const receiptOptions: Array<{ expectedBlockHash?: string; expectedBlockNumber?: number }> = [];
        const applied: Array<{ blockNumber: number; txIndex: number }> = [];
        const chain = recoveryChain({
          resolveCanonicalFinalizationReceipt: async (_txHash, options = {}) => {
            receiptOptions.push(options);
            if (phase === 'block-a') {
              return { status: 'confirmed', receipt: confirmedReceipt() };
            }
            if (
              options.expectedBlockHash?.toLowerCase() === BLOCK_HASH.toLowerCase()
              && options.expectedBlockNumber === 123
            ) return { status: 'reorged' };
            return {
              status: 'confirmed',
              receipt: confirmedReceipt({
                blockNumber: replacementBlockNumber,
                blockHash: replacementBlockHash,
                txIndex: 5,
              }),
            };
          },
        });
        const recovery = new FinalizationRecovery(
          store,
          chain,
          { info: () => {}, warn: () => {} },
          {
            ...recoveryMaterializer(),
            apply: async ({ blockNumber, txIndex }) => {
              applied.push({ blockNumber, txIndex });
              return 'applied' as const;
            },
          },
        );
        const initialMessage = message();
        await expect(recovery.processLiveOutcome({
          rawMessage: encodeFinalizationMessage(initialMessage),
          contextGraphId: CONTEXT_GRAPH,
          sourcePeerId: '12D3KooWPublisher',
          candidate: parsedMessage(initialMessage),
        })).resolves.toEqual({ status: 'handled' });
        expect(await store.list()).toMatchObject([{
          state: 'SETTLED',
          generation: 0,
          verifiedEvidence: {
            blockNumber: 123,
            blockHash: BLOCK_HASH,
            txIndex: 4,
          },
        }]);

        phase = 'block-b';
        await store.close();
        store = await openSqliteFinalizationRecoveryStore(directory);
        const reopenedRecovery = new FinalizationRecovery(
          store,
          chain,
          { info: () => {}, warn: () => {} },
          {
            ...recoveryMaterializer(),
            apply: async ({ blockNumber, txIndex }) => {
              applied.push({ blockNumber, txIndex });
              return 'applied' as const;
            },
          },
        );
        await expect(reopenedRecovery.replayMatching({
          chainId: chain.chainId,
          contextGraphId: CONTEXT_GRAPH,
          onChainCgId: '42',
          ual: UAL,
          merkleRoot: `0x${'00'.repeat(32)}`,
          kaId: PACKED_KA_ID.toString(),
        })).resolves.toBe('recovered');

        expect(receiptOptions).toContainEqual({
          expectedBlockHash: BLOCK_HASH,
          expectedBlockNumber: 123,
        });
        expect(receiptOptions.at(-1)).toEqual({});
        expect(applied).toEqual([
          { blockNumber: 123, txIndex: 4 },
          { blockNumber: replacementBlockNumber, txIndex: 5 },
        ]);
        expect(await store.list()).toMatchObject([{
          state: 'SETTLED',
          generation: 1,
          verifiedEvidence: {
            blockNumber: replacementBlockNumber,
            blockHash: replacementBlockHash,
            txIndex: 5,
          },
        }]);

        await store.close();
        store = await openSqliteFinalizationRecoveryStore(directory);
        const recoveryAfterSecondRestart = new FinalizationRecovery(
          store,
          chain,
          { info: () => {}, warn: () => {} },
          {
            ...recoveryMaterializer(),
            apply: async ({ blockNumber, txIndex }) => {
              applied.push({ blockNumber, txIndex });
              return 'applied' as const;
            },
          },
        );
        await expect(recoveryAfterSecondRestart.replayMatching({
          chainId: chain.chainId,
          contextGraphId: CONTEXT_GRAPH,
          onChainCgId: '42',
          ual: UAL,
          merkleRoot: `0x${'00'.repeat(32)}`,
          kaId: PACKED_KA_ID.toString(),
        })).resolves.toBe('recovered');
        expect(receiptOptions.at(-1)).toEqual({
          expectedBlockHash: replacementBlockHash,
          expectedBlockNumber: replacementBlockNumber,
        });
        expect(applied).toEqual([
          { blockNumber: 123, txIndex: 4 },
          { blockNumber: replacementBlockNumber, txIndex: 5 },
        ]);
        expect(await store.list()).toMatchObject([{
          state: 'SETTLED',
          generation: 1,
          verifiedEvidence: {
            blockNumber: replacementBlockNumber,
            blockHash: replacementBlockHash,
            txIndex: 5,
          },
        }]);
      } finally {
        await store?.close().catch(() => {});
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['a different Merkle root', `0x${'ff'.repeat(32)}`],
    ['the same Merkle root at a newer assertion version', `0x${'00'.repeat(32)}`],
  ] as const)(
    'does not let an older canonical SETTLED entry mask %s',
    async (_case, reconciledMerkleRoot) => {
      const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settled-update-'));
      let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
      try {
        store = await openSqliteFinalizationRecoveryStore(directory);
        let rootCount = 1n;
        let receiptCalls = 0;
        const chain = recoveryChain({
          getMerkleRootCount: async () => rootCount,
          resolveCanonicalFinalizationReceipt: async () => {
            receiptCalls += 1;
            return { status: 'confirmed', receipt: confirmedReceipt() };
          },
        });
        const recovery = new FinalizationRecovery(
          store,
          chain,
          { info: () => {}, warn: () => {} },
          recoveryMaterializer(),
        );
        await expect(recovery.processLiveOutcome({
          rawMessage: encodeFinalizationMessage(message()),
          contextGraphId: CONTEXT_GRAPH,
          sourcePeerId: '12D3KooWPublisher',
          candidate: parsedMessage(),
        })).resolves.toEqual({ status: 'handled' });
        expect(await store.list()).toMatchObject([{
          state: 'SETTLED',
          assertionVersion: '1',
        }]);

        rootCount = 2n;
        await expect(recovery.replayMatching({
          chainId: chain.chainId,
          contextGraphId: CONTEXT_GRAPH,
          onChainCgId: '42',
          ual: UAL,
          merkleRoot: reconciledMerkleRoot,
          kaId: PACKED_KA_ID.toString(),
        })).resolves.toBe('none');

        expect(receiptCalls).toBe(2);
        expect(await store.list()).toMatchObject([{
          state: 'SETTLED',
          assertionVersion: '1',
          generation: 0,
        }]);
      } finally {
        await store?.close().catch(() => {});
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('does not share SETTLED replay outcomes across concurrent chain roots', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settled-flights-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    let releaseReceipts = () => {};
    try {
      store = await openSqliteFinalizationRecoveryStore(directory);
      let holdReplayReceipts = false;
      let replayReceiptCalls = 0;
      const receiptGate = new Promise<void>((resolve) => {
        releaseReceipts = resolve;
      });
      const chain = recoveryChain({
        resolveCanonicalFinalizationReceipt: async () => {
          if (holdReplayReceipts) {
            replayReceiptCalls += 1;
            await receiptGate;
          }
          return { status: 'confirmed', receipt: confirmedReceipt() };
        },
      });
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      await recovery.processLive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });

      holdReplayReceipts = true;
      const replay = {
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        kaId: PACKED_KA_ID.toString(),
      };
      const currentRootReplay = recovery.replayMatching({
        ...replay,
        merkleRoot: `0x${'00'.repeat(32)}`,
      });
      await vi.waitFor(() => expect(replayReceiptCalls).toBe(1));
      const newerRootReplay = recovery.replayMatching({
        ...replay,
        merkleRoot: `0x${'ff'.repeat(32)}`,
      });
      releaseReceipts();

      await expect(Promise.all([currentRootReplay, newerRootReplay]))
        .resolves.toEqual(['recovered', 'none']);
      expect(replayReceiptCalls).toBe(2);
    } finally {
      releaseReceipts();
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails closed when a SETTLED replacement changes a non-placement field', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settled-conflict-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      let receiptCalls = 0;
      let applyCalls = 0;
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async () => {
            receiptCalls += 1;
            return { status: 'confirmed', receipt: confirmedReceipt() };
          },
        }),
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          apply: async () => {
            applyCalls += 1;
            return 'applied' as const;
          },
        },
      );
      const initialMessage = message();
      await recovery.processLive({
        rawMessage: encodeFinalizationMessage(initialMessage),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(initialMessage),
      });
      const conflictingMessage = message({
        blockNumber: 124,
        publicTripleCount: 2,
        accessPolicy: 'allowList',
        allowedPeers: ['12D3KooWReader'],
      });
      await recovery.processLive({
        rawMessage: encodeFinalizationMessage(conflictingMessage),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(conflictingMessage),
      });

      expect(receiptCalls).toBe(1);
      expect(applyCalls).toBe(1);
      expect(await store.list()).toMatchObject([{
        state: 'SETTLED',
        generation: 0,
        verifiedEvidence: { blockNumber: 123, blockHash: BLOCK_HASH },
      }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('backs off transient SETTLED disappearance before bounded invalidation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settled-missing-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      let now = 1_000;
      let missing = false;
      let receiptCalls = 0;
      let invalidations = 0;
      store = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
      const chain = recoveryChain({
        resolveCanonicalFinalizationReceipt: async () => {
          receiptCalls += 1;
          return missing
            ? { status: 'not-found' as const }
            : { status: 'confirmed' as const, receipt: confirmedReceipt() };
        },
      });
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          invalidateVerified: async () => {
            invalidations += 1;
            return 'invalidated' as const;
          },
        },
      );
      await recovery.processLive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      });
      missing = true;
      const replay = {
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      };

      await expect(recovery.replayMatching(replay)).resolves.toBe('retry-pending');
      let [deferred] = await store.list();
      expect(deferred).toMatchObject({
        state: 'SETTLED',
        attemptCount: 1,
        lastError: 'settled canonical receipt is not-found',
      });
      now = deferred.nextAttemptAt!;
      missing = false;
      await expect(recovery.replayMatching(replay)).resolves.toBe('recovered');
      expect(await store.list()).toMatchObject([{
        state: 'SETTLED',
        attemptCount: 0,
      }]);
      missing = true;

      for (let attempt = 1; attempt < 5; attempt += 1) {
        await expect(recovery.replayMatching(replay)).resolves.toBe('retry-pending');
        [deferred] = await store.list();
        expect(deferred).toMatchObject({
          state: 'SETTLED',
          attemptCount: attempt,
          lastError: 'settled canonical receipt is not-found',
        });
        expect(deferred.nextAttemptAt).toBeGreaterThan(now);
        const callsBeforeBackoffProbe = receiptCalls;
        await expect(recovery.replayMatching(replay)).resolves.toBe('retry-pending');
        expect(receiptCalls).toBe(callsBeforeBackoffProbe);
        now = deferred.nextAttemptAt!;
      }

      await expect(recovery.replayMatching(replay)).resolves.toBe('invalidated');
      expect(invalidations).toBe(1);
      expect(await store.list()).toMatchObject([{
        state: 'REJECTED',
        attemptCount: 4,
        lastError: 'canonical receipt disappeared after bounded retries',
      }]);
    } finally {
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not spend the SETTLED receipt budget on pre-materialization attempts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settled-fresh-budget-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      let now = 1_000;
      let missing = false;
      let applyCalls = 0;
      let invalidations = 0;
      store = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
      const chain = recoveryChain({
        resolveCanonicalFinalizationReceipt: async () => missing
          ? { status: 'not-found' as const }
          : { status: 'confirmed' as const, receipt: confirmedReceipt() },
      });
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          apply: async () => {
            applyCalls += 1;
            return applyCalls <= 4 ? 'deferred' as const : 'applied' as const;
          },
          invalidateVerified: async () => {
            invalidations += 1;
            return 'invalidated' as const;
          },
        },
      );
      const liveInput = {
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      };

      for (let attempt = 0; attempt < 5; attempt += 1) {
        await recovery.processLive(liveInput);
        const [current] = await store.list();
        if (current?.state !== 'SETTLED' && current?.nextAttemptAt !== null) {
          now = current!.nextAttemptAt!;
        }
      }
      expect(await store.list()).toMatchObject([{
        state: 'SETTLED',
        attemptCount: 0,
      }]);

      missing = true;
      await expect(recovery.replayMatching({
        chainId: chain.chainId,
        contextGraphId: CONTEXT_GRAPH,
        onChainCgId: '42',
        ual: UAL,
        merkleRoot: `0x${'00'.repeat(32)}`,
        kaId: PACKED_KA_ID.toString(),
      })).resolves.toBe('retry-pending');
      expect(invalidations).toBe(0);
      const [deferred] = await store.list();
      expect(deferred).toMatchObject({
        state: 'SETTLED',
        attemptCount: 1,
        lastError: 'settled canonical receipt is not-found',
      });
      expect(deferred.nextAttemptAt).toBeGreaterThan(now);
      now = deferred.nextAttemptAt!;
    } finally {
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not let duplicate live gossip bypass SETTLED receipt backoff', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settled-live-backoff-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      let now = 1_000;
      let missing = false;
      let receiptCalls = 0;
      let prepareCalls = 0;
      let invalidations = 0;
      store = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
      const chain = recoveryChain({
        resolveCanonicalFinalizationReceipt: async () => {
          receiptCalls += 1;
          return missing
            ? { status: 'not-found' as const }
            : { status: 'confirmed' as const, receipt: confirmedReceipt() };
        },
      });
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        {
          ...recoveryMaterializer(),
          prepare: async () => {
            prepareCalls += 1;
            return recoveryMaterializer().prepare();
          },
          invalidateVerified: async () => {
            invalidations += 1;
            return 'invalidated' as const;
          },
        },
      );
      const liveInput = {
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWUntrustedRelay',
        candidate: parsedMessage(),
      };
      await recovery.processLive(liveInput);

      missing = true;
      await recovery.processLive(liveInput);
      const [deferred] = await store.list();
      expect(deferred).toMatchObject({
        state: 'SETTLED',
        attemptCount: 1,
        lastError: 'settled canonical receipt is not-found',
      });
      expect(receiptCalls).toBe(2);
      expect(prepareCalls).toBe(2);

      for (let duplicate = 0; duplicate < 5; duplicate += 1) {
        await recovery.processLive(liveInput);
      }
      expect(receiptCalls).toBe(2);
      expect(prepareCalls).toBe(2);
      expect(invalidations).toBe(0);
      expect(await store.list()).toMatchObject([{
        state: 'SETTLED',
        attemptCount: 1,
        nextAttemptAt: deferred.nextAttemptAt,
      }]);

      now = deferred.nextAttemptAt!;
      await recovery.processLive(liveInput);
      expect(receiptCalls).toBe(3);
      expect(prepareCalls).toBe(3);
      expect(invalidations).toBe(0);
      expect(await store.list()).toMatchObject([{
        state: 'SETTLED',
        attemptCount: 2,
      }]);
    } finally {
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('starts the count of missing receipts anew when a repeated message finds the receipt again', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-settled-live-found-'));
    let store: Awaited<ReturnType<typeof openSqliteFinalizationRecoveryStore>> | undefined;
    try {
      let now = 1_000;
      let missing = false;
      store = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
      const recovery = new FinalizationRecovery(
        store,
        recoveryChain({
          resolveCanonicalFinalizationReceipt: async () => missing
            ? { status: 'not-found' as const }
            : { status: 'confirmed' as const, receipt: confirmedReceipt() },
        }),
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      const liveInput = {
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        sourcePeerId: '12D3KooWPublisher',
        candidate: parsedMessage(),
      };
      await recovery.processLive(liveInput);
      missing = true;
      await recovery.processLive(liveInput);
      const [deferred] = await store.list();
      expect(deferred).toMatchObject({ state: 'SETTLED', attemptCount: 1 });

      now = deferred.nextAttemptAt!;
      missing = false;
      await recovery.processLive(liveInput);

      expect(await store.list()).toMatchObject([{ state: 'SETTLED', attemptCount: 0 }]);
    } finally {
      await store?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('makes unsupported adapter capability explicit without fabricating ordering', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dkg-finalization-recovery-unsupported-'));
    try {
      const store = await openSqliteFinalizationRecoveryStore(directory);
      const chain = recoveryChain({ resolveCanonicalFinalizationReceipt: undefined });
      const recovery = new FinalizationRecovery(
        store,
        chain,
        { info: () => {}, warn: () => {} },
        recoveryMaterializer(),
      );
      const entry = await recovery.receive({
        rawMessage: encodeFinalizationMessage(message()),
        contextGraphId: CONTEXT_GRAPH,
        candidate: parsedMessage(),
      });
      expect(await recovery.resolveCanonicalReceipt(parsedMessage())).toEqual({
        status: 'unsupported',
      });
      if (!entry) throw new Error('expected durable RECEIVED entry');
      await recovery.markUnsupported(entry);
      expect(await store.list()).toMatchObject([{ state: 'UNSUPPORTED' }]);
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
