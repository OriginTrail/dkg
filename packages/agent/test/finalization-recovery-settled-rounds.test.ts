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
import { ExactGraphReadError, StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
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

  /** Goes on to the next look of the worker, which is at most a minute away. */
  async function nextLook(): Promise<void> {
    for (let round = 0; round < 13; round += 1) {
      if ((await workerRounds(1)).length > 0) return;
    }
    throw new Error('the worker did not look at the entry any more');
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

  /** An hour of looks at growing pauses, up to one a minute. */
  function expectGrowingPauses(looks: number[]): void {
    const pauses = looks.slice(1).map((at, index) => at - looks[index]);
    expect(pauses).toEqual([...pauses].sort((left, right) => left - right));
    expect(pauses.at(-1)).toBe(60_000);
    expect(looks).toHaveLength(64);
  }

  it('keeps looking at growing pauses for content that is nowhere on this node', async () => {
    await settleThenMissReceipt();
    await fixture.store.dropGraph(vmGraph);
    await fixture.store.dropGraph(swmGraph);

    expectGrowingPauses(await workerRounds());

    expect(await entry()).toMatchObject({ state: 'SETTLED', lastError: 'background replay found no canonical finalization match' });
  });

  it('puts the content back when the shared copy arrives later', async () => {
    await settleThenMissReceipt();
    const shared = await fixture.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${swmGraph}> { ?s ?p ?o } }`);
    if (shared.type !== 'quads') throw new Error('expected the shared rows');
    await fixture.store.dropGraph(vmGraph);
    await fixture.store.dropGraph(swmGraph);
    await workerRounds(120);
    expect(await fixture.store.countQuads(vmGraph)).toBe(0);

    await fixture.store.insert(shared.quads.map((quad) => ({ ...quad, graph: swmGraph })));

    expect(await workerRounds()).toHaveLength(1);
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);
    await expectFinished();
  });

  it.each([
    ['too busy', new StoreSchedulerBusyError('queue_full', 'background', 'query')],
    ['away', new Error('fetch failed')],
  ])('puts missing content back after a look at which the graph store was %s', async (_case, error) => {
    await settleThenMissReceipt();
    await fixture.store.dropGraph(vmGraph);
    const query = vi.spyOn(fixture.store, 'query').mockRejectedValue(error);
    expect(await workerRounds(1)).toHaveLength(1);
    expect(query).toHaveBeenCalled();
    query.mockRestore();

    expect(await workerRounds()).toHaveLength(1);
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);
    await expectFinished();
  });

  it('keeps looking at growing pauses while the graph store is too busy', async () => {
    await settleThenMissReceipt();
    vi.spyOn(fixture.store, 'query')
      .mockRejectedValue(new StoreSchedulerBusyError('queue_full', 'background', 'query'));

    expectGrowingPauses(await workerRounds());
  });

  it('puts missing content back after a look at which the version could not be read', async () => {
    await settleThenMissReceipt();
    await fixture.store.dropGraph(vmGraph);
    versions = undefined;
    expect(await workerRounds(1)).toHaveLength(1);
    versions = 1n;

    expect(await workerRounds()).toHaveLength(1);
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);
    await expectFinished();
  });

  it('ends after one look when the content is too large to compare', async () => {
    await settleThenMissReceipt();
    vi.spyOn(fixture.store, 'query').mockRejectedValue(new ExactGraphReadError({
      kind: 'limit', code: 'QUAD_COUNT_LIMIT_EXCEEDED', graphIri: vmGraph, message: 'too many rows',
    }));

    expect(await workerRounds()).toHaveLength(1);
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
    for (let look = 0; look < 3; look += 1) await nextLook();
    // One attempt from the repeated message and three here, of which three count as missing.
    expect(await entry()).toMatchObject({ state: 'SETTLED', attemptCount: 4, failureStreak: 3 });
    receipt = 'confirmed';

    expect(await workerRounds()).toHaveLength(1);
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);
    await expectFinished();
  });

  it('still takes the content back when the receipt stays missing', async () => {
    await settleThenMissReceipt();
    receipt = 'not-found';

    expect(await workerRounds()).toHaveLength(5);
    expect(await entry()).toMatchObject({ state: 'REJECTED' });
    expect(await fixture.store.countQuads(vmGraph)).toBe(0);
  });

  it('keeps the content after several looks without an answer and one that finds no receipt', async () => {
    await settleThenMissReceipt();
    receipt = 'pending';
    for (let look = 0; look < 6; look += 1) await nextLook();
    receipt = 'not-found';
    await nextLook();
    expect(await entry()).toMatchObject({ state: 'SETTLED' });
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);

    receipt = 'confirmed';
    expect(await workerRounds()).toHaveLength(1);
    await expectFinished();
  });

  it('starts the count of missing receipts again at every other answer', async () => {
    await settleThenMissReceipt();
    for (let turn = 0; turn < 3; turn += 1) {
      receipt = 'not-found';
      for (let look = 0; look < 4; look += 1) await nextLook();
      receipt = 'pending';
      await nextLook();
    }

    expect(await entry()).toMatchObject({ state: 'SETTLED' });
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);
  });

  it('takes the content back at the next look when the graph store was busy at the fifth missing receipt', async () => {
    await settleThenMissReceipt();
    receipt = 'not-found';
    for (let look = 0; look < 4; look += 1) await nextLook();
    const query = vi.spyOn(fixture.store, 'query')
      .mockRejectedValue(new StoreSchedulerBusyError('queue_full', 'background', 'query'));
    await nextLook();
    query.mockRestore();
    expect(await entry()).toMatchObject({ state: 'SETTLED', lastError: 'settled canonical invalidation is deferred' });
    expect(await fixture.store.countQuads(vmGraph)).toBe(2);

    await nextLook();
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

      // However long it has waited, one missing receipt does not take the content back.
      receipt = 'not-found';
      await nextLook();
      expect(await entry()).toMatchObject({ state: 'SETTLED', publisherUpgradePending: true });
      expect(await fixture.store.countQuads(vmGraph)).toBe(2);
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
