// SPDX-License-Identifier: Apache-2.0
/**
 * What the recovery worker does with a settled finalization whose receipt could
 * not be read for a moment: an hour of its five-second rounds on a manual clock,
 * with every look and every chain request counted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGraphKnowledgeAssetScope, encodeFinalizationMessage, type FinalizationMessageMsg } from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { FinalizationHandler } from '../src/finalization-handler.js';
import type { FinalizationRecovery } from '../src/finalization-recovery.js';
import { FINALIZATION_RECOVERY_WORKER_POLL_INTERVAL_MS } from '../src/finalization-recovery-worker.js';
import { openSqliteFinalizationRecoveryStore, type SqliteFinalizationRecoveryStore } from '../src/finalization-recovery-sqlite-store.js';
import {
  AUTHOR,
  CG,
  PACKED_KA_ID,
  RECOVERY_BLOCK_HASH,
  UAL,
  createGraphFinalizationFixture,
  reconcileGraphScoped,
} from './_helpers/graph-finalization-fixture.js';
import { stageKnowledgeAssetInSharedMemory } from './_helpers/staged-knowledge-asset.js';

const PUBLISHER_PEER = '12D3KooWPublisher';
const RELAY_PEER = '12D3KooWRelay';
const ROUNDS_PER_HOUR = 60 * 60 * 1_000 / FINALIZATION_RECOVERY_WORKER_POLL_INTERVAL_MS;

type Receipt = 'confirmed' | 'moved' | 'pending' | 'not-found';

describe('worker rounds over a settled finalization', () => {
  let directory: string;
  let inbox: SqliteFinalizationRecoveryStore;
  let fixture: ReturnType<typeof createGraphFinalizationFixture>;
  let handler: FinalizationHandler;
  let message: FinalizationMessageMsg;
  let vmGraph: string;
  let swmGraph: string;
  let now: number;
  let receipt: Receipt;
  /** How many versions the chain has; undefined: the endpoint does not answer. */
  let versions: bigint | undefined;
  let requests: { binding: number; versions: number; receipt: number };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-settled-rounds-'));
    now = 1_000_000;
    receipt = 'confirmed';
    versions = 1n;
    requests = { binding: 0, versions: 0, receipt: 0 };
    inbox = await openSqliteFinalizationRecoveryStore(directory, { now: () => now });
    fixture = createGraphFinalizationFixture();
    ({ message, vmGraph, swmGraph } = await fixture.stageGraph());
    message = { ...message, accessPolicy: 'allowList', allowedPeers: ['12D3KooWReader'] };
    const chain = {
      chainId: 'base:84532',
      getLatestMerkleRoot: async () => versions === 1n ? message.kcMerkleRoot : new Uint8Array(32).fill(7),
      getMerkleRootCount: async () => {
        requests.versions += 1;
        if (versions === undefined) throw new Error('endpoint does not answer');
        return versions;
      },
      getKAContextGraphId: async () => {
        requests.binding += 1;
        return 42n;
      },
      resolveCanonicalFinalizationReceipt: async (_txHash, expected = {}) => {
        requests.receipt += 1;
        if (receipt === 'pending' || receipt === 'not-found') return { status: receipt };
        const moved = receipt === 'moved';
        if (moved && expected.expectedBlockHash === RECOVERY_BLOCK_HASH) return { status: 'reorged' };
        return {
          status: 'confirmed',
          receipt: {
            txHash: message.txHash,
            blockNumber: moved ? 124 : 123,
            blockHash: moved ? `0x${'ef'.repeat(32)}` : RECOVERY_BLOCK_HASH,
            txIndex: 4,
            merkleRoot: message.kcMerkleRoot,
            publisherAddress: message.publisherAddress,
            authorAddress: AUTHOR,
            batchId: PACKED_KA_ID,
            kaId: PACKED_KA_ID,
            startKAId: PACKED_KA_ID,
            endKAId: PACKED_KA_ID,
          },
        };
      },
    } as ChainAdapter;
    handler = new FinalizationHandler(fixture.store, chain, {
      recoveryStore: inbox,
      resolveContextGraphOnChainId: async () => '42',
      finalizationRecoveryEligibility: async () => true,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await inbox.close();
    await fixture.store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const deliver = (from: string) => handler.handleFinalizationMessage(encodeFinalizationMessage(message), CG, from);

  async function entry() {
    const entries = await inbox.list();
    expect(entries).toHaveLength(1);
    return entries[0];
  }

  /** Settled, and a repeated message then met an endpoint that could not show the receipt. */
  async function settleThenMissReceipt(repeatedBy = RELAY_PEER): Promise<void> {
    await deliver(RELAY_PEER);
    expect(await entry()).toMatchObject({ state: 'SETTLED', attemptCount: 0 });
    receipt = 'pending';
    await deliver(repeatedBy);
    expect(await entry()).toMatchObject({ state: 'SETTLED', attemptCount: 1, nextAttemptAt: now + 1_000 });
    receipt = 'confirmed';
    requests = { binding: 0, versions: 0, receipt: 0 };
  }

  /** The times, in ms from the start, at which the worker looked at the entry. */
  async function workerRounds(rounds = ROUNDS_PER_HOUR, beforeRound?: (round: number) => void): Promise<number[]> {
    const { recovery } = handler as unknown as { recovery: Pick<FinalizationRecovery<never>, 'processDueBatch'> };
    const start = now;
    const looks: number[] = [];
    for (let round = 0; round < rounds; round += 1) {
      now += FINALIZATION_RECOVERY_WORKER_POLL_INTERVAL_MS;
      beforeRound?.(round);
      if (await recovery.processDueBatch(16) > 0) looks.push(now - start);
    }
    return looks;
  }

  async function expectFinished(): Promise<void> {
    const finished = await entry();
    expect(finished).toMatchObject({ state: 'SETTLED', attemptCount: 0, publisherUpgradePending: false });
    expect(finished.nextAttemptAt).toBeUndefined();
    expect(finished.lastError).toBeUndefined();
  }

  async function stageNewerShare(): Promise<void> {
    await fixture.store.dropGraph(swmGraph);
    await stageKnowledgeAssetInSharedMemory({
      store: fixture.store,
      contextGraphId: CG,
      scope: createGraphKnowledgeAssetScope(UAL, '2'),
      triples: [{ subject: 'urn:asset:newer', predicate: 'urn:predicate:value', object: '"newer"', graph: swmGraph }],
      shareOperationId: 'settled-rounds-newer-share',
      publisherPeerId: PUBLISHER_PEER,
    });
  }

  it('ends after one look when the chain has a newer version', async () => {
    await settleThenMissReceipt();
    versions = 2n;

    expect(await workerRounds()).toHaveLength(1);
    expect(requests).toEqual({ binding: 1, versions: 1, receipt: 1 });
    await expectFinished();
  });

  it('ends an entry that an earlier version left in the endless rounds, also after a restart', async () => {
    await settleThenMissReceipt();
    versions = 2n;
    const { key, generation } = await entry();
    await inbox.clearSettledRetry(key, generation);
    await inbox.recordAttempt(key, generation, 'background replay found no canonical finalization match', {
      mode: 'ordinary', retryDelayMs: 2_000,
    });
    expect(await entry()).toMatchObject({ state: 'SETTLED', attemptCount: 1, failureStreak: 0, nextAttemptAt: now + 2_000 });

    expect(await workerRounds()).toHaveLength(1);
    await expectFinished();
  });

  it('ends after one look when the version is current and its content is here', async () => {
    await settleThenMissReceipt();

    expect(await workerRounds()).toHaveLength(1);
    expect(requests.receipt).toBe(1);
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);
    await expectFinished();
  });

  it('puts missing content back from the shared copy in its one look', async () => {
    await settleThenMissReceipt();
    await fixture.store.dropGraph(vmGraph);

    expect(await workerRounds()).toHaveLength(1);
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);
    await expectFinished();
  });

  it('leaves content that is nowhere on this node to chain reconciliation', async () => {
    await settleThenMissReceipt();
    await fixture.store.dropGraph(vmGraph);
    await fixture.store.dropGraph(swmGraph);

    expect(await workerRounds()).toHaveLength(1);
    expect(requests.receipt).toBe(1);
    await expectFinished();
    // With this answer the reconciler keeps the asset open and asks other nodes for it.
    await expect(reconcileGraphScoped(handler, message)).resolves.toBe('no-swm');
  });

  it('ends after one look when the graph store is too busy to compare the content', async () => {
    await settleThenMissReceipt();
    const query = vi.spyOn(fixture.store, 'query')
      .mockRejectedValue(new StoreSchedulerBusyError('queue_full', 'background', 'query'));

    expect(await workerRounds()).toHaveLength(1);
    expect(query).toHaveBeenCalled();
    expect(requests.receipt).toBe(1);
    await expectFinished();
  });

  it.each([1n, 2n])('waits longer and longer for a pending receipt and ends once it is confirmed (%s versions)', async (count) => {
    await settleThenMissReceipt();
    versions = count;
    receipt = 'pending';
    const confirmedAt = 20 * 60 * 1_000;
    const start = now;

    const looks = await workerRounds(ROUNDS_PER_HOUR, () => {
      if (now - start >= confirmedAt) receipt = 'confirmed';
    });

    const pauses = looks.slice(1).map((at, index) => at - looks[index]);
    expect(pauses).toEqual([...pauses].sort((left, right) => left - right));
    expect(Math.max(...pauses)).toBe(60_000);
    // One look after the receipt is there, and none in the remaining forty minutes.
    expect(looks.filter((at) => at >= confirmedAt)).toHaveLength(1);
    expect(looks.length).toBeLessThan(30);
    expect(requests.receipt).toBe(looks.length);
    await expectFinished();
  });

  it('counts each missing receipt once and ends when it is confirmed, also with a newer version on chain', async () => {
    await settleThenMissReceipt();
    versions = 2n;
    receipt = 'not-found';
    let looks = 0;
    while (looks < 3) looks += (await workerRounds(1)).length;
    // One miss from the repeated message and three here: the fifth in a row would take the content back.
    expect(await entry()).toMatchObject({ state: 'SETTLED', attemptCount: 4 });
    receipt = 'confirmed';

    expect(await workerRounds()).toHaveLength(1);
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);
    await expectFinished();
  });

  it('still takes the content back when the receipt stays missing', async () => {
    await settleThenMissReceipt();
    receipt = 'not-found';

    expect(await workerRounds()).toHaveLength(4);
    expect(await entry()).toMatchObject({ state: 'REJECTED' });
    expect(await fixture.store.countQuads(vmGraph)).toBe(0);
  });

  it('applies a waiting publisher upgrade although the chain has a newer version', async () => {
    await settleThenMissReceipt(PUBLISHER_PEER);
    expect(await entry()).toMatchObject({ publisherUpgradePending: true });
    versions = 2n;

    expect(await workerRounds()).toHaveLength(1);
    expect(await entry()).toMatchObject({
      state: 'SETTLED', generation: 1, publisherUpgradePending: false, verifiedEvidence: { accessPolicy: 'allowList' },
    });
    await expectFinished();
  });

  it('ends a waiting publisher upgrade when the chain and the shared copy are both past its version', async () => {
    await settleThenMissReceipt(PUBLISHER_PEER);
    versions = 2n;
    await stageNewerShare();

    expect(await workerRounds()).toHaveLength(1);
    // The evidence stays, so that later chain events still find the entry.
    expect(await entry()).toMatchObject({ generation: 0, verifiedEvidence: { accessPolicy: 'ownerOnly' } });
    await expectFinished();
  });

  it.each([['the version is current', 1n], ['the endpoint does not tell the version', undefined]] as const)(
    'keeps a publisher upgrade waiting at growing pauses while %s',
    async (_case, count) => {
      await settleThenMissReceipt(PUBLISHER_PEER);
      versions = count;
      await stageNewerShare();

      const looks = await workerRounds();

      expect(looks.length).toBeGreaterThan(50);
      expect(looks.length).toBeLessThan(70);
      expect(looks.at(-1)! - looks.at(-2)!).toBe(60_000);
      expect(await entry()).toMatchObject({ state: 'SETTLED', publisherUpgradePending: true });
    },
  );

  it('finds the finished entry again when the chain is reorganised later', async () => {
    await settleThenMissReceipt();
    versions = 2n;
    expect(await workerRounds()).toHaveLength(1);
    await expectFinished();

    // The newer version is gone again, and the publish is in another block.
    versions = 1n;
    receipt = 'moved';
    await expect(reconcileGraphScoped(handler, message)).resolves.toBe('already-confirmed');

    expect(await entry()).toMatchObject({
      state: 'SETTLED', generation: 1, verifiedEvidence: { blockNumber: 124, blockHash: `0x${'ef'.repeat(32)}` },
    });
    expect(await workerRounds()).toEqual([]);
  });

  it('still takes an upgrade from the publisher after the entry has ended', async () => {
    await settleThenMissReceipt();
    versions = 2n;
    expect(await workerRounds()).toHaveLength(1);

    await deliver(PUBLISHER_PEER);

    expect(await entry()).toMatchObject({ state: 'SETTLED', generation: 1, verifiedEvidence: { accessPolicy: 'allowList' } });
    expect(await workerRounds()).toEqual([]);
  });
});
