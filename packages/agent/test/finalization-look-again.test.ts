import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOOK_AGAIN_MAX_WAITING,
  encodeFinalizationMessage,
  type FinalizationMessageMsg,
} from '@origintrail-official/dkg-core';
import type { CanonicalFinalizationReceiptResolution, ChainAdapter } from '@origintrail-official/dkg-chain';
import { StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { FinalizationHandler } from '../src/finalization-handler.js';
import { FINALIZATION_RECOVERY_WORKER_POLL_INTERVAL_MS } from '../src/finalization-recovery-worker.js';
import {
  openSqliteFinalizationRecoveryStore,
  type SqliteFinalizationRecoveryStore,
} from '../src/finalization-recovery-sqlite-store.js';
import {
  AUTHOR,
  CG,
  PACKED_KA_ID,
  RECOVERY_BLOCK_HASH,
  createGraphFinalizationFixture,
  type GraphFinalizationFixture,
} from './_helpers/graph-finalization-fixture.js';

const PEER = '12D3KooWPublisher';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('FinalizationHandler and a chain endpoint that is behind', () => {
  let store: GraphFinalizationFixture['store'];
  let dir: string;
  let inbox: SqliteFinalizationRecoveryStore;
  let handler: FinalizationHandler;
  let message: FinalizationMessageMsg;
  let vmGraph: string;
  let start: number;
  /** What the endpoints show; the tests change it. */
  let receipt: (sinceStartMs: number, txHash: string) => CanonicalFinalizationReceiptResolution;
  let binding: (sinceStartMs: number) => bigint;
  let receiptLooks: number[];
  let bindingLooks: number;

  beforeEach(async () => {
    const fixture = createGraphFinalizationFixture();
    store = fixture.store;
    ({ message, vmGraph } = await fixture.stageGraph());
    // No copy of the asset yet: the fixture leaves an older one.
    await store.dropGraph(vmGraph);
    dir = await mkdtemp(join(tmpdir(), 'dkg-look-again-'));
    inbox = await openSqliteFinalizationRecoveryStore(dir);
    receipt = () => confirmed();
    binding = () => 42n;
    receiptLooks = [];
    bindingLooks = 0;
    handler = new FinalizationHandler(store, {
      chainId: 'otp:20430',
      getLatestMerkleRoot: async () => message.kcMerkleRoot,
      getMerkleRootCount: async () => 1n,
      getKAContextGraphId: async () => { bindingLooks += 1; return binding(Date.now() - start); },
      resolveCanonicalFinalizationReceipt: async (txHash: string) => {
        receiptLooks.push(Date.now() - start);
        return receipt(Date.now() - start, txHash);
      },
    } as unknown as ChainAdapter, {
      recoveryStore: inbox,
      resolveContextGraphOnChainId: async () => '42',
      finalizationRecoveryEligibility: async () => true,
    });
    handler.startRecoveryWorker();
    // The worker's first beat is over, the next one comes after all looks of a test.
    await pause(20);
    start = Date.now();
  });
  afterEach(async () => {
    await handler.stopRecoveryWorker();
    await inbox.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  function confirmed(): CanonicalFinalizationReceiptResolution {
    return {
      status: 'confirmed',
      receipt: {
        txHash: message.txHash, blockNumber: Number(message.blockNumber), blockHash: RECOVERY_BLOCK_HASH, txIndex: 4,
        merkleRoot: message.kcMerkleRoot, publisherAddress: message.publisherAddress, authorAddress: AUTHOR,
        batchId: PACKED_KA_ID, kaId: PACKED_KA_ID, startKAId: PACKED_KA_ID, endKAId: PACKED_KA_ID,
      },
    };
  }
  const deliver = (overrides: Partial<FinalizationMessageMsg> = {}, peer = PEER) =>
    handler.handleFinalizationMessage(encodeFinalizationMessage({ ...message, ...overrides }), CG, peer);
  const states = async () => (await inbox.list()).map(({ state }) => state);

  it('asks no more than before when the transaction is visible at once', async () => {
    await deliver();
    expect(await store.countQuads(vmGraph)).toBe(2);
    await pause(700);
    expect(receiptLooks).toHaveLength(1);
    expect(bindingLooks).toBe(1);
  });

  it.each([[300, 2, 'not-found'], [800, 3, 'pending'], [1_700, 4, 'not-found']] as const)(
    'has the asset soon after its receipt becomes visible (after %i ms, look %i, %s until then)',
    async (visibleAfterMs, expectedLooks, status) => {
      receipt = (sinceStart) => sinceStart >= visibleAfterMs ? confirmed() : { status };
      await deliver();
      expect(Date.now() - start).toBeLessThan(300); // the delivery itself does not wait
      await vi.waitFor(async () => expect(await states()).toEqual(['SETTLED']), { timeout: 2_600 });
      expect(await store.countQuads(vmGraph)).toBe(2);
      expect(receiptLooks).toHaveLength(expectedLooks);
      expect(Date.now() - start).toBeLessThan(FINALIZATION_RECOVERY_WORKER_POLL_INTERVAL_MS / 2);
    });

  it('has the asset soon after its binding to the graph becomes visible', async () => {
    binding = (sinceStart) => sinceStart >= 800 ? 42n : 0n;
    await deliver();
    await vi.waitFor(async () => expect(await states()).toEqual(['SETTLED']), { timeout: 2_600 });
    expect(await store.countQuads(vmGraph)).toBe(2);
    expect(receiptLooks).toHaveLength(3);
  });

  it('leaves the entry as the first look left it when nothing becomes visible', async () => {
    receipt = () => ({ status: 'not-found' });
    await deliver();
    const [first] = await inbox.list();
    await pause(2_400);
    expect(receiptLooks).toHaveLength(4);
    // Counted looks would put the entry off for hours after the third one.
    expect(await inbox.list()).toEqual([first]);
    expect(first).toMatchObject({ state: 'RECEIVED', attemptCount: 1, failureStreak: 1 });
  });

  it.each([
    ['a refused transaction', () => { receipt = () => ({ status: 'rejected' }); }],
    ['another graph', () => { binding = () => 43n; }],
    ['endpoints that do not answer', () => { receipt = () => { throw new Error('no endpoint answered'); }; }],
  ])('does not look again soon at %s', async (_label, arrange) => {
    arrange();
    await deliver();
    await pause(700);
    expect(receiptLooks).toHaveLength(1);
    expect(await store.countQuads(vmGraph)).toBe(0);
  });

  it('records a later look that finds another obstacle, and stops looking', async () => {
    receipt = (sinceStart) => sinceStart >= 300 ? confirmed() : { status: 'not-found' };
    await deliver();
    vi.spyOn(store, 'query').mockRejectedValue(new StoreSchedulerBusyError('busy'));
    await vi.waitFor(async () => expect(await inbox.list()).toMatchObject([
      { state: 'RECEIVED', lastError: 'store scheduler remained busy' },
    ]), { timeout: 1_500 });
    await pause(600);
    expect(receiptLooks).toHaveLength(2);
  });

  it('survives a later look that fails', async () => {
    receipt = () => ({ status: 'not-found' });
    await deliver();
    vi.spyOn(inbox, 'get').mockRejectedValue(new Error('disk'));
    await pause(1_200);
    expect(receiptLooks).toHaveLength(1);
    expect(await states()).toEqual(['RECEIVED']);
  });

  it('does not look up a duplicate while the message waits', async () => {
    receipt = () => ({ status: 'not-found' });
    await deliver();
    await pause(1_200); // the entry's own deadline is over by now
    expect(receiptLooks).toHaveLength(3);
    await deliver({}, '12D3KooWOther');
    expect(receiptLooks).toHaveLength(3);
  });

  it('bounds the looks for many made-up transactions and still takes the real one meanwhile', async () => {
    const count = LOOK_AGAIN_MAX_WAITING + 8;
    receipt = (_sinceStart, txHash) => txHash === message.txHash ? confirmed() : { status: 'not-found' };
    for (let i = 0; i < count; i += 1) {
      // From two senders: the inbox itself takes only so many of one.
      await deliver({ txHash: `0x${i.toString(16).padStart(64, '0')}` }, `12D3KooWOther${i % 2}`);
    }
    await deliver();
    expect(await store.countQuads(vmGraph)).toBe(2);
    await pause(2_400);
    expect(receiptLooks).toHaveLength(1 + count + 3 * LOOK_AGAIN_MAX_WAITING);
  });

  it('ends the waits when the worker stops, and takes up waiting again after a new start', async () => {
    receipt = () => ({ status: 'not-found' });
    await deliver();
    const stopping = Date.now();
    await handler.stopRecoveryWorker();
    expect(Date.now() - stopping).toBeLessThan(300);
    await pause(700);
    expect(receiptLooks).toHaveLength(1);
    await deliver({ txHash: `0x${'9'.repeat(64)}` });
    await pause(700);
    expect(receiptLooks).toHaveLength(2); // nothing waits while the worker is stopped

    handler.startRecoveryWorker();
    await deliver({ txHash: `0x${'8'.repeat(64)}` });
    receiptLooks = [];
    await pause(700);
    expect(receiptLooks.length).toBeGreaterThanOrEqual(1);
  });
});
