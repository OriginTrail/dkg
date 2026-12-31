/**
 * #3591 — funding-aware claims and the retry after a top-up, through a real publisher.
 *
 * A wallet the chain refuses for funds takes no further claims. The refused job is proven
 * ineffective (the node turned its transaction away before the mempool), so the publisher retries
 * it by itself, and a wallet that can pay claims it; while none can, it waits as `accepted`. A job
 * whose transaction may have been sent keeps its wallet and its hold throughout, across a restart.
 */
import { Interface } from 'ethers';
import { describe, expect, it } from 'vitest';
import { NO_FUNDED_PUBLISHER_WALLET_CODE } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { QuorumUnmetError, TripleStoreAsyncLiftPublisher, type AsyncLiftPublisherConfig } from '../src/index.js';
import { isHeldForChainProof } from '../src/async-lift-retry-disposition.js';
import type { PersistedFailedJob } from '../src/async-lift-publisher-utils.js';
import {
  WALLET_FUNDING_COOLDOWN_BASE_MS,
  WALLET_FUNDING_COOLDOWN_MAX_MS,
  WALLET_FUNDING_EVIDENCE_TTL_MS,
} from '../src/async-lift-wallet-funding.js';
import { retryBroadcastEndpointSet } from '../../chain/src/evm-adapter-rpc.js';
import { RpcFailoverClient } from '../../chain/src/rpc-failover-client.js';
import { nameRefusedRegistrationWallet } from '../../chain/src/context-graph-registration-error.js';
import {
  KA_VM_EXECUTOR_TX_HASH, kaVmPublishRequest, kaVmRecoveryEvidence, recoveredResolution, stageKnowledgeAssetShareSnapshot,
} from '../../../scripts/testing/ka-vm-publish.js';
import { completeResult } from './_helpers/journal-completion.js';

/** What a publication costs unless a test prices it otherwise; the node states it when it refuses. */
const COST = 2_047n;
const RETRY_MS = 10;
/** Past the claim lease of five minutes. */
const LOCK_LEASE_PAST_MS = 6 * 60_000;

/** An endpoint that may have taken the transaction, then lost its answer. */
const lostAnswer = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
/** A node turning the transaction away before the mempool. */
const refusal = () => Object.assign(
  new Error(`insufficient funds for gas * price + value: balance 1, tx cost ${COST}, overshot ${COST - 1n}`),
  { code: 'INSUFFICIENT_FUNDS' },
);

/** Loses its answer the first time; asked again, it refuses, as a node that lags behind the mempool can. */
function lostAnswerThenRefusal() {
  let sends = 0;
  return () => (sends++ === 0 ? lostAnswer() : refusal());
}

/** The adapter's real broadcast path, set retries included, over two endpoints that answer as scripted. */
function realSend(first: () => Error, second: () => Error) {
  const endpoint = (answer: () => Error, rpcUrl: string) => {
    const provider = { broadcastTransaction: async () => { throw answer(); } };
    return { providerForRequest: async () => provider as never, rpcUrl };
  };
  const endpoints = [endpoint(first, 'https://rpc-1.example'), endpoint(second, 'https://rpc-2.example')];
  const client = new RpcFailoverClient(() => endpoints, () => 'evm:31337', {
    prepareForSigning: async () => { throw new Error('a signed transaction is never prepared again'); },
  });
  return (txHash: string) => retryBroadcastEndpointSet(() => client.broadcast('0xsigned', txHash, 'V10 publish'));
}

function fixture(store = new OxigraphStore()) {
  const clock = { now: 1_000 };
  const balances = new Map<string, bigint>();
  /** Publication costs by request name. */
  const costs = new Map<string, bigint>();
  /** What each wallet's Publishing Conviction Account can still cover. */
  const coverage = new Map<string, bigint>();
  /** Wallets with no TRAC of their own: the adapter finds them unfundable before signing unless an account covers them. */
  const tracShort = new Set<string>();
  /** Wallets that reached the executor, in order: a claim that was never made never signs. */
  const signed: string[] = [];
  /** The publications those claims were for, in the same order. */
  const attempted: string[] = [];
  /** Errors the next executions throw before signing anything. */
  const beforeSigning: unknown[] = [];
  /** Errors every execution of a publication throws before signing anything, by request name. */
  const refuseByName = new Map<string, () => unknown>();
  /** The publications whose transaction the node took, in order. */
  const sent: string[] = [];
  /** Wallets whose balances cannot be read. */
  const unreadable = new Set<string>();
  /** Wallets whose next send is ambiguous: the write-ahead is recorded, then the RPC times out. */
  const ambiguous = new Set<string>();
  /** The send itself, where a test wants the real one. */
  let send: ((txHash: string) => Promise<void>) | undefined;
  let refusedTx = 0;
  let ids = 0;
  const handler: NonNullable<AsyncLiftPublisherConfig['knowledgeAssetVmPublishHandler']> = {
    execute: async ({ walletId, request, publishOptions }) => {
      signed.push(walletId);
      attempted.push(request.name);
      const early = beforeSigning.shift();
      if (early !== undefined) throw early;
      const refused = refuseByName.get(request.name);
      if (refused) throw refused();
      if (tracShort.has(walletId) && (coverage.get(walletId) ?? 0n) === 0n) {
        throw Object.assign(new Error('No operational wallet has enough funds to publish'), { code: NO_FUNDED_PUBLISHER_WALLET_CODE });
      }
      const cost = costs.get(request.name) ?? COST;
      const covered = (balances.get(walletId) ?? 0n) >= cost;
      const txHash = covered ? KA_VM_EXECUTOR_TX_HASH : (`0x${(++refusedTx).toString(16).padStart(64, 'a')}` as `0x${string}`);
      await publishOptions.onBeforeBroadcast?.({ txHash, operationKind: 'create' });
      if (ambiguous.delete(walletId)) throw new Error('ETIMEDOUT: request timed out');
      await send?.(txHash);
      // The node turns away what the wallet cannot pay for, before the mempool, and says why.
      if (!covered) {
        throw new Error(`insufficient funds for gas * price + value: address 0x00000000000000000000000000000000000000a1 have ${balances.get(walletId) ?? 0n} want ${cost}`);
      }
      sent.push(request.name);
      await publishOptions.onBroadcastAccepted?.({ txHash, operationKind: 'create' });
      return completeResult();
    },
    finalizeRecovered: async () => {},
  };
  return {
    store,
    clock,
    signed,
    attempted,
    beforeSigning,
    refuseByName,
    sent,
    unreadable,
    ambiguous,
    tracShort,
    fund: (walletId: string, wei: bigint) => { balances.set(walletId, wei); },
    cover: (walletId: string, wei: bigint) => { coverage.set(walletId, wei); },
    price: (name: string, wei: bigint) => { costs.set(name, wei); },
    sendThrough: (real: (txHash: string) => Promise<void>) => { send = real; },
    publisher: (config: AsyncLiftPublisherConfig = {}) => new TripleStoreAsyncLiftPublisher(store, {
      now: () => clock.now,
      idGenerator: () => `job-${++ids}`,
      retryBackoffBaseMs: RETRY_MS,
      retryBackoffMaxMs: RETRY_MS,
      retryJitterRatio: 0,
      knowledgeAssetVmPublishHandler: handler,
      walletBalanceReader: async (walletId) => {
        if (unreadable.has(walletId)) throw new Error('rpc down');
        return {
          native: balances.get(walletId) ?? 0n,
          trac: tracShort.has(walletId) ? 0n : null,
          pca: coverage.get(walletId) ?? 0n,
        };
      },
      ...config,
    }),
  };
}

/** Let a balance reading the claim started land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Poll one wallet once a minute, as its loop does, for as long as `during` says. Returns how often it signed. */
async function pollEveryMinute(
  f: ReturnType<typeof fixture>,
  publisher: TripleStoreAsyncLiftPublisher,
  walletId: string,
  during: (elapsedMs: number) => boolean,
) {
  const start = f.clock.now;
  const before = f.signed.length;
  while (during(f.clock.now - start)) {
    await publisher.processNext(walletId);
    await settle();
    f.clock.now += 60_000;
  }
  return f.signed.length - before;
}

async function refuseOn(f: ReturnType<typeof fixture>, publisher: TripleStoreAsyncLiftPublisher, walletId: string, name: string) {
  const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name }));
  const refused = await publisher.processNext(walletId);
  expect(refused?.jobId).toBe(jobId);
  expect(refused?.status).toBe('failed');
  return { jobId, refused: refused as PersistedFailedJob };
}

describe('funding-aware claims and retry after a top-up (#3591)', () => {
  it('retries a refused job by itself, on a wallet that can pay, and the refused wallet claims nothing more', async () => {
    const f = fixture();
    f.fund('short', 1_907n);
    f.fund('funded', 10_000n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });

    const { jobId, refused } = await refuseOn(f, publisher, 'short', 'refused');
    expect(refused.failure).toMatchObject({ code: 'insufficient_funds', retryable: true, resolution: 'reset_to_accepted' });
    // Proven ineffective: the refused transaction holds nothing, and the retry is scheduled.
    expect(refused.broadcast?.txHash).toBeDefined();
    expect(isHeldForChainProof(refused)).toBe(false);
    expect(refused.timestamps.nextRetryAt).toBe(f.clock.now + RETRY_MS);
    expect(publisher.describeConfiguredRetryState(refused)).toMatchObject({ autoRetryEligible: true, waitingReason: 'backoff' });

    f.clock.now += RETRY_MS;
    // The sweep reaccepts the due retry, but the refused wallet does not claim it.
    expect(await publisher.processNext('short')).toBeNull();
    const waiting = await publisher.getStatus(jobId);
    expect(waiting?.status).toBe('accepted');
    // The refused hash travels on, accounted for: the refusal proved it can never take effect.
    expect(waiting?.recovery).toMatchObject({ txHashChecked: refused.broadcast!.txHash, txHashAccounted: true });

    // Another wallet claims it at once: the refused wallet's stated cost was that wallet's own.
    const done = await publisher.processNext('funded');
    expect(done).toMatchObject({ jobId, status: 'finalized', claim: { walletId: 'funded' } });
    expect(f.signed).toEqual(['short', 'funded']);
  });

  it('keeps the retried job accepted while no wallet can pay, and proceeds after a top-up', async () => {
    const f = fixture();
    f.fund('short-a', 1_907n);
    f.fund('short-b', 1_000n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId } = await refuseOn(f, publisher, 'short-a', 'waiting');

    // The retry goes to the other wallet, which is refused as well.
    f.clock.now += RETRY_MS;
    expect(await publisher.processNext('short-a')).toBeNull();
    expect(await publisher.processNext('short-b')).toMatchObject({ jobId, status: 'failed', failure: { code: 'insufficient_funds' } });
    // Both are out now: the next retry waits as accepted, and neither wallet claims it.
    f.clock.now += RETRY_MS;
    expect(await publisher.processNext('short-a')).toBeNull();
    expect(await publisher.processNext('short-b')).toBeNull();
    expect((await publisher.getStatus(jobId))?.status).toBe('accepted');
    expect(f.signed).toEqual(['short-a', 'short-b']);

    // Topped up: after its cooldown the wallet reads its balance again and claims.
    f.fund('short-b', 5_000n);
    f.clock.now += WALLET_FUNDING_COOLDOWN_BASE_MS;
    expect(await publisher.processNext('short-b')).toBeNull();
    await settle();
    expect(await publisher.processNext('short-b')).toMatchObject({ jobId, status: 'finalized', claim: { walletId: 'short-b' } });
    expect(f.signed).toEqual(['short-a', 'short-b', 'short-b']);
  });

  it('lets a cheaper job proceed on a smaller wallet after an expensive job was refused', async () => {
    const f = fixture();
    f.fund('short', 1_907n);
    f.fund('small', 500n);
    f.price('cheap', 100n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    await refuseOn(f, publisher, 'short', 'expensive');

    // The node stated 2047 for the expensive transaction. That is no minimum for other wallets.
    const cheap = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'cheap' }));
    expect(await publisher.processNext('small')).toMatchObject({ jobId: cheap, status: 'finalized', claim: { walletId: 'small' } });
    expect(f.signed).toEqual(['short', 'small']);
  });

  it('lets a wallet refused before signing back once a Publishing Conviction Account covers it, with no transfer to the wallet', async () => {
    const f = fixture();
    f.fund('agent', 10_000n);
    f.tracShort.add('agent');
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId, refused } = await refuseOn(f, publisher, 'agent', 'pca');
    // Refused before signing, with no stated cost: nothing was broadcast.
    expect(refused.failure.code).toBe('insufficient_funds');
    expect(refused.broadcast).toBeUndefined();

    f.clock.now += RETRY_MS;
    expect(await publisher.processNext('agent')).toBeNull();
    await settle();
    f.clock.now += WALLET_FUNDING_COOLDOWN_BASE_MS;
    expect(await publisher.processNext('agent')).toBeNull();
    await settle();
    expect(await publisher.processNext('agent')).toBeNull();
    expect((await publisher.getStatus(jobId))?.status).toBe('accepted');

    // The wallet is registered for a funded account: neither of its balances changes.
    f.cover('agent', 500n);
    f.clock.now += 2 * WALLET_FUNDING_COOLDOWN_BASE_MS;
    expect(await publisher.processNext('agent')).toBeNull();
    await settle();
    expect(await publisher.processNext('agent')).toMatchObject({ jobId, status: 'finalized', claim: { walletId: 'agent' } });
    expect(f.signed).toEqual(['agent', 'agent']);
  });

  it('lets a wallet back when its top-up landed before the first reading, because the refusal says what it saw', async () => {
    const f = fixture();
    f.fund('raced', 10_000n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });

    // Refused on nothing, with 10,000 on the wallet by the time the first reading answers. No reading
    // changes after that, so only what the refusal carried can show the top-up.
    f.beforeSigning.push(Object.assign(new Error('No operational wallet has enough funds to publish'), {
      code: NO_FUNDED_PUBLISHER_WALLET_CODE,
      balances: [{ address: 'raced', nativeWei: 0n, tracWei: null }],
    }));
    const { jobId } = await refuseOn(f, publisher, 'raced', 'raced');
    await settle();

    f.clock.now += WALLET_FUNDING_COOLDOWN_BASE_MS;
    expect(await publisher.processNext('raced')).toBeNull();
    await settle();
    expect(await publisher.processNext('raced')).toMatchObject({ jobId, status: 'finalized', claim: { walletId: 'raced' } });
  });

  it('after a top-up, the refused job proceeds while an ambiguous one keeps its wallet and its hold, across a restart', async () => {
    const f = fixture();
    f.fund('short', 1_907n);
    f.fund('sender', 10_000n);
    f.ambiguous.add('sender');
    const before = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });

    const ambiguousJob = await before.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'ambiguous' }));
    expect(await before.processNext('sender')).toMatchObject({ jobId: ambiguousJob, status: 'broadcast' });
    const { jobId } = await refuseOn(f, before, 'short', 'refused');

    // Restart: a new publisher over the same store keeps nothing in memory. The retry schedule and
    // the hold are in the store.
    f.fund('short', 10_000n);
    f.clock.now += RETRY_MS;
    const after = f.publisher();
    const done = await after.processNext('short');
    expect(done).toMatchObject({ jobId, status: 'finalized', claim: { walletId: 'short' } });
    // The ambiguous job still owns its wallet and is still waiting for chain proof.
    expect(await after.processNext('sender')).toBeNull();
    expect(await after.getStatus(ambiguousJob)).toMatchObject({ status: 'broadcast', claim: { walletId: 'sender' } });
    expect(f.signed).toEqual(['sender', 'short', 'short']);
  });

  it('keeps a job held when an endpoint refuses a transaction an earlier endpoint may have accepted', async () => {
    const f = fixture();
    f.fund('sender', 10_000n);
    f.fund('other', 10_000n);
    f.sendThrough(realSend(lostAnswerThenRefusal(), refusal));
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });

    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'lost-answer' }));
    const sent = await publisher.processNext('sender');

    // Not a refusal: the hash stays on the job, which keeps its wallet and waits for chain proof.
    expect(sent).toMatchObject({ jobId, status: 'broadcast', broadcast: { txHash: KA_VM_EXECUTOR_TX_HASH, walletId: 'sender' } });
    expect(sent?.failure).toBeUndefined();

    // Nothing resets or re-runs it, however long it waits and whichever wallet asks.
    f.clock.now += WALLET_FUNDING_COOLDOWN_BASE_MS;
    expect(await publisher.processNext('other')).toBeNull();
    expect(await publisher.processNext('sender')).toBeNull();
    const restarted = f.publisher();
    expect(await restarted.processNext('other')).toBeNull();
    expect(await restarted.getStatus(jobId)).toMatchObject({ status: 'broadcast', broadcast: { txHash: KA_VM_EXECUTOR_TX_HASH } });
    expect(f.signed).toEqual(['sender']);
  });

  it('still takes a refusal that is the first answer for a refusal, through the same send path', async () => {
    const f = fixture();
    f.fund('short', 10_000n);
    f.sendThrough(realSend(refusal, refusal));
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });

    const { refused } = await refuseOn(f, publisher, 'short', 'refused-first');

    expect(refused.failure.code).toBe('insufficient_funds');
    expect(isHeldForChainProof(refused)).toBe(false);
    expect(refused.timestamps.nextRetryAt).toBe(f.clock.now + RETRY_MS);
  });

  it('does not hold a re-run that fails before signing on the refused transaction', async () => {
    const f = fixture();
    f.fund('short', 1_907n);
    f.fund('funded', 10_000n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId } = await refuseOn(f, publisher, 'short', 'rerun');

    f.clock.now += RETRY_MS;
    expect(await publisher.processNext('short')).toBeNull();
    f.beforeSigning.push(new QuorumUnmetError({ collected: 2, required: 3, dialled: 2 }));
    const failed = await publisher.processNext('funded') as PersistedFailedJob;
    expect(failed).toMatchObject({ jobId, status: 'failed', failure: { code: 'quorum_unmet' } });
    expect(failed.broadcast).toBeUndefined();
    expect(isHeldForChainProof(failed)).toBe(false);
    expect(publisher.describeConfiguredRetryState(failed)).toMatchObject({ autoRetryEligible: true, waitingReason: 'backoff' });

    // Its own retry keeps the inherited hash accounted, so it can never be held on it later either.
    f.clock.now += RETRY_MS;
    expect(await publisher.processNext('short')).toBeNull();
    expect(await publisher.getStatus(jobId)).toMatchObject({
      status: 'accepted',
      recovery: { txHashChecked: failed.recovery!.txHashChecked, txHashAccounted: true },
    });
  });

  it('keeps the refused transaction accounted when a re-run is interrupted and reset', async () => {
    const f = fixture();
    f.fund('short', 1_907n);
    f.fund('funded', 10_000n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId, refused } = await refuseOn(f, publisher, 'short', 'interrupted');
    const refusedTx = refused.broadcast!.txHash;

    f.clock.now += RETRY_MS;
    expect(await publisher.processNext('short')).toBeNull();
    const lastRetriedAt = f.clock.now;
    // A worker claims the re-run and dies: its lease runs out and recovery puts the job back.
    expect((await publisher.claimNext('funded'))?.jobId).toBe(jobId);
    f.clock.now += LOCK_LEASE_PAST_MS;
    expect(await publisher.recover()).toBe(1);
    // It also keeps the time of its last retry, which is its place in the claim order.
    expect(await publisher.getStatus(jobId)).toMatchObject({
      status: 'accepted',
      timestamps: { lastRetriedAt },
      recovery: { txHashChecked: refusedTx, txHashAccounted: true },
    });

    // The next attempt fails before signing: nothing holds it on a transaction no proof can settle.
    f.beforeSigning.push(new QuorumUnmetError({ collected: 2, required: 3, dialled: 2 }));
    const failed = await publisher.processNext('funded') as PersistedFailedJob;
    expect(failed).toMatchObject({ jobId, status: 'failed', failure: { code: 'quorum_unmet' } });
    expect(isHeldForChainProof(failed)).toBe(false);
  });

  it('keeps a job through more refusals for funds than its retry budget, and runs it after a top-up', async () => {
    const f = fixture();
    f.fund('short', 1_907n);
    const publisher = f.publisher({ maxRetries: 3 });
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId } = await refuseOn(f, publisher, 'short', 'waiting');

    // One attempt an hour: well past the three retries this job has for other failures.
    const attempts = await pollEveryMinute(f, publisher, 'short', (elapsed) => elapsed < 12 * WALLET_FUNDING_EVIDENCE_TTL_MS);
    expect(attempts).toBeGreaterThan(10);
    // It waits as accepted, and none of those attempts counts as a retry.
    expect(await publisher.getStatus(jobId)).toMatchObject({
      status: 'accepted',
      retries: { retryCount: 0, maxRetries: 3, lastRetryReason: 'insufficient_funds' },
    });

    f.fund('short', 5_000n);
    await pollEveryMinute(f, publisher, 'short', (elapsed) => elapsed <= 2 * WALLET_FUNDING_COOLDOWN_MAX_MS);
    expect(await publisher.getStatus(jobId)).toMatchObject({ status: 'finalized', claim: { walletId: 'short' } });
  });

  it('says a job refused for funds more often than its retry budget is still retried by the publisher', async () => {
    const f = fixture();
    const publisher = f.publisher({ maxRetries: 2 });
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId } = await refuseOn(f, publisher, 'short-0', 'refused');
    for (let wallet = 1; wallet <= 5; wallet += 1) {
      f.clock.now += RETRY_MS;
      const refused = await publisher.processNext(`short-${wallet}`);
      expect(refused).toMatchObject({ jobId, status: 'failed', failure: { code: 'insufficient_funds' } });
      expect(publisher.describeConfiguredRetryState(refused!)).toEqual({ autoRetryEligible: true, waitingReason: 'backoff' });
    }
  });

  it('gives a cheaper job behind an unaffordable one its turn, and the older job runs first again after a top-up', async () => {
    const f = fixture();
    f.fund('short', 500n);
    f.price('cheap', 100n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const expensive = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'expensive' }));
    f.clock.now += 1;
    const cheap = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'cheap' }));
    expect(await publisher.processNext('short')).toMatchObject({ jobId: expensive, status: 'failed' });

    // The wallet stays out for its hour. Its one attempt then goes to the job that has had none.
    await pollEveryMinute(f, publisher, 'short', (elapsed) => elapsed < 2 * WALLET_FUNDING_EVIDENCE_TTL_MS);
    expect(await publisher.getStatus(cheap)).toMatchObject({ status: 'finalized' });
    expect(f.attempted.slice(0, 2)).toEqual(['expensive', 'cheap']);

    // The refused job keeps a place in the line: work that arrives after its last attempt waits behind it.
    f.price('later', 100n);
    f.clock.now += 1;
    const later = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'later' }));
    f.fund('short', 10_000n);
    const seen = f.attempted.length;
    await pollEveryMinute(f, publisher, 'short', (elapsed) => elapsed <= 2 * WALLET_FUNDING_COOLDOWN_MAX_MS);
    expect(f.attempted.slice(seen)).toEqual(['expensive', 'later']);
    expect(await publisher.getStatus(expensive)).toMatchObject({ status: 'finalized' });
    expect(await publisher.getStatus(later)).toMatchObject({ status: 'finalized' });
  });

  it('still ends a job whose other failures use up the budget, whatever refusals for funds came between them', async () => {
    const f = fixture();
    f.fund('funded', 10_000n);
    const publisher = f.publisher({ maxRetries: 2 });
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const quorum = () => new QuorumUnmetError({ collected: 2, required: 3, dialled: 2 });
    const fail = async (walletId: string, code: string, retryCount: number) => {
      f.clock.now += RETRY_MS;
      const failed = await publisher.processNext(walletId);
      expect(failed).toMatchObject({ jobId, status: 'failed', failure: { code }, retries: { retryCount } });
      return failed!;
    };
    const { jobId } = await refuseOn(f, publisher, 'short-0', 'mixed');
    f.beforeSigning.push(quorum());
    await fail('funded', 'quorum_unmet', 0);
    await fail('short-1', 'insufficient_funds', 1);
    await fail('short-2', 'insufficient_funds', 1);
    // The refusals gave nothing back: one retry was spent, and the second is the last.
    f.beforeSigning.push(quorum());
    await fail('funded', 'quorum_unmet', 1);
    f.beforeSigning.push(quorum());
    const last = await fail('funded', 'quorum_unmet', 2);
    expect(publisher.describeConfiguredRetryState(last)).toMatchObject({ autoRetryEligible: false, waitingReason: 'exhausted' });

    f.clock.now += WALLET_FUNDING_EVIDENCE_TTL_MS;
    expect(await publisher.processNext('funded')).toBeNull();
    expect((await publisher.getStatus(jobId))?.status).toBe('failed');
  });

  it('ends a job at its first refusal for funds once its other failures used up the budget', async () => {
    const f = fixture();
    const publisher = f.publisher({ maxRetries: 1 });
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    f.beforeSigning.push(new QuorumUnmetError({ collected: 2, required: 3, dialled: 2 }));
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'spent' }));
    expect(await publisher.processNext('short')).toMatchObject({ jobId, failure: { code: 'quorum_unmet' } });
    f.clock.now += RETRY_MS;
    const refused = await publisher.processNext('short');
    expect(refused).toMatchObject({ jobId, status: 'failed', failure: { code: 'insufficient_funds' }, retries: { retryCount: 1 } });
    expect(refused?.timestamps.nextRetryAt).toBeUndefined();
    expect(publisher.describeConfiguredRetryState(refused!)).toMatchObject({ autoRetryEligible: false, waitingReason: 'exhausted' });
  });

  it('ends a job no wallet can pay for once others are paid for, and those are not held up any longer', async () => {
    const f = fixture();
    f.fund('small', 500n);
    const publisher = f.publisher({ maxRetries: 3 });
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const expensive = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'expensive' }));
    const cheap: string[] = [];
    for (let minute = 0; minute < 8 * 60; minute += 1) {
      if (minute % 10 === 0) {
        f.price(`cheap-${minute}`, 100n);
        cheap.push(await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: `cheap-${minute}` })));
      }
      await publisher.processNext('small');
      await settle();
      f.clock.now += 60_000;
    }

    const ended = await publisher.getStatus(expensive);
    expect(ended).toMatchObject({ status: 'failed', failure: { code: 'insufficient_funds' }, retries: { retryCount: 3 } });
    expect(publisher.describeConfiguredRetryState(ended!)).toMatchObject({ autoRetryEligible: false, waitingReason: 'exhausted' });
    // The first refusal is free, and then one for each of the three retries.
    expect(f.attempted.filter((name) => name === 'expensive')).toHaveLength(5);
    const last = await publisher.getStatus(cheap.at(-1)!);
    expect(last).toMatchObject({ status: 'finalized' });
    expect(last!.timestamps.broadcastAt).toBe(last!.timestamps.acceptedAt);
  });

  it.each([
    ['is published at once', false],
    ['is settled by recovery', true],
  ])('counts the first refusal for funds after another job is paid for, and none after that, when that job %s', async (_name, recovered) => {
    const f = fixture();
    f.fund('funded', 500n);
    f.price('cheap', 100n);
    const publisher = f.publisher({
      chainProofResolver: async () => recoveredResolution(),
      knowledgeAssetVmPublishRecoveryResolver: async () => kaVmRecoveryEvidence(),
    });
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId } = await refuseOn(f, publisher, 'short-0', 'expensive');
    const refused = async (walletId: string, retryCount: number) => {
      f.clock.now += RETRY_MS;
      expect(await publisher.processNext(walletId)).toMatchObject({ jobId, status: 'failed', failure: { code: 'insufficient_funds' }, retries: { retryCount } });
    };
    await refused('short-1', 0);

    const cheap = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'cheap' }));
    if (recovered) f.ambiguous.add('funded');
    f.clock.now += RETRY_MS;
    expect((await publisher.processNext('funded'))?.jobId).toBe(cheap);
    if (recovered) expect(await publisher.recover()).toBe(1);
    expect((await publisher.getStatus(cheap))?.status).toBe('finalized');

    await refused('short-2', 0);
    await refused('short-3', 1);
    await refused('short-4', 1);
    await refused('short-5', 1);
  });

  it('makes fewer and fewer attempts when the chain keeps refusing a wallet whose balance reads as enough', async () => {
    const f = fixture();
    f.fund('refused', 10_000n);
    f.sendThrough(realSend(refusal, refusal));
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId } = await refuseOn(f, publisher, 'refused', 'refused');

    const attempts = await pollEveryMinute(f, publisher, 'refused', (elapsed) => elapsed < 24 * WALLET_FUNDING_EVIDENCE_TTL_MS);
    expect(attempts).toBeGreaterThan(100);
    expect(attempts).toBeLessThanOrEqual(150);
    expect((await publisher.getStatus(jobId))?.failure).toBeUndefined();
  });

  it('spaces the attempts of a wallet whose balance cannot be read, and the job still runs once it can pay', async () => {
    const f = fixture();
    f.fund('dark', 1n);
    f.unreadable.add('dark');
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId } = await refuseOn(f, publisher, 'dark', 'dark');

    await pollEveryMinute(f, publisher, 'dark', (elapsed) => elapsed < WALLET_FUNDING_EVIDENCE_TTL_MS);
    // At the longest wait there is one attempt in ten minutes or so, not one a minute.
    const attempts = await pollEveryMinute(f, publisher, 'dark', (elapsed) => elapsed < 4 * WALLET_FUNDING_EVIDENCE_TTL_MS);
    expect(attempts).toBeGreaterThan(12);
    expect(attempts).toBeLessThanOrEqual(24);

    f.fund('dark', 5_000n);
    await pollEveryMinute(f, publisher, 'dark', (elapsed) => elapsed <= 2 * WALLET_FUNDING_COOLDOWN_MAX_MS);
    expect(await publisher.getStatus(jobId)).toMatchObject({ status: 'finalized', claim: { walletId: 'dark' } });
  });
});

/** The node's primary wallet pays for the Context Graph's registration, not the wallet that claimed the job. */
describe('a registration refused for funds before the publication', () => {
  const refusedRegistration = (walletAddress: string) =>
    Object.defineProperty(refusal(), 'refusedWalletAddress', { value: walletAddress, enumerable: false });

  it('leaves the funded wallet that claimed the job in the rotation, and another job goes through at once', async () => {
    const f = fixture();
    f.fund('funded', 10_000n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    f.beforeSigning.push(refusedRegistration('0xNode'));
    const { jobId, refused } = await refuseOn(f, publisher, 'funded', 'unregistered');
    expect(refused.failure).toMatchObject({ code: 'insufficient_funds', retryable: true });

    const other = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'other' }));
    expect(await publisher.processNext('funded')).toMatchObject({ jobId: other, status: 'finalized' });

    // The refused job has its retry due when the node's wallet has waited, not after the short retry delay.
    expect(refused.timestamps.nextRetryAt).toBe(f.clock.now + WALLET_FUNDING_COOLDOWN_BASE_MS);
    expect(publisher.describeConfiguredRetryState(refused)).toMatchObject({ autoRetryEligible: true, waitingReason: 'backoff' });
    f.clock.now += WALLET_FUNDING_COOLDOWN_BASE_MS - 1;
    expect(await publisher.processNext('funded')).toBeNull();
    f.clock.now += 1;
    expect(await publisher.processNext('funded')).toMatchObject({ jobId, status: 'finalized', retries: { lastRetryReason: 'insufficient_funds' } });
  });

  it('sets the node\'s wallet aside when it is one of the queue\'s, whatever wallet claimed the job', async () => {
    const f = fixture();
    f.fund('0xnode', 1n);
    f.fund('funded', 10_000n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    f.beforeSigning.push(refusedRegistration('0xNODE'));
    await refuseOn(f, publisher, 'funded', 'unregistered');

    const other = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'other' }));
    expect(await publisher.processNext('0xnode')).toBeNull();
    expect(await publisher.processNext('funded')).toMatchObject({ jobId: other, status: 'finalized' });
    expect(f.signed).toEqual(['funded', 'funded']);
  });

  it('gives ten jobs that wait for the same registration one wait, which doubles only once it is over', async () => {
    const f = fixture();
    f.fund('funded', 10_000n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const names = Array.from({ length: 10 }, (_, i) => `waiting-${i}`);
    const jobs: string[] = [];
    for (const name of names) jobs.push(await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name })));
    f.beforeSigning.push(...Array.from({ length: 20 }, () => refusedRegistration('0xNode')));
    const refuseAll = async () => {
      const due: Array<number | undefined> = [];
      for (const _ of jobs) {
        const refused = await publisher.processNext('funded');
        expect(refused).toMatchObject({ status: 'failed', failure: { code: 'insufficient_funds' } });
        due.push(refused?.timestamps.nextRetryAt);
        f.clock.now += 1;
      }
      return due;
    };

    const first = f.clock.now + WALLET_FUNDING_COOLDOWN_BASE_MS;
    expect(await refuseAll()).toEqual(jobs.map(() => first));
    f.clock.now = first;
    expect(await refuseAll()).toEqual(jobs.map(() => first + 2 * WALLET_FUNDING_COOLDOWN_BASE_MS));

    f.clock.now = first + 2 * WALLET_FUNDING_COOLDOWN_BASE_MS;
    for (const _ of jobs) expect((await publisher.processNext('funded'))?.status).toBe('finalized');
  });

  it('keeps the job for a shortage of any length, with few attempts, and spends no retry', async () => {
    const f = fixture();
    f.fund('funded', 10_000n);
    const publisher = f.publisher();
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    f.beforeSigning.push(...Array.from({ length: 1_000 }, () => refusedRegistration('0xNode')));
    const { jobId } = await refuseOn(f, publisher, 'funded', 'unregistered');

    const attempts = await pollEveryMinute(f, publisher, 'funded', (elapsed) => elapsed < 4 * WALLET_FUNDING_EVIDENCE_TTL_MS);
    expect(attempts).toBeGreaterThan(12);
    expect(attempts).toBeLessThanOrEqual(30);
    expect(await publisher.getStatus(jobId)).toMatchObject({ status: 'failed', retries: { retryCount: 0, lastRetryReason: 'insufficient_funds' } });

    f.beforeSigning.length = 0;
    await pollEveryMinute(f, publisher, 'funded', (elapsed) => elapsed <= WALLET_FUNDING_COOLDOWN_MAX_MS);
    expect((await publisher.getStatus(jobId))?.status).toBe('finalized');
  });

  /** The adapter's own error when the primary wallet has gas but not the TRAC for the registration deposit. */
  const missingDeposit = (walletAddress: string) => nameRefusedRegistrationWallet(Object.assign(
    new Error('execution reverted (unknown custom error)'),
    { code: 'CALL_EXCEPTION', data: new Interface(['error TooLowBalance(address,uint256,uint256)']).encodeErrorResult('TooLowBalance', [`0x${'a1'.repeat(20)}`, 0n, 10n ** 20n]) },
  ), walletAddress);

  /** Refuses `unregistered` while the primary wallet is short; every ten minutes another job is there to be paid for. */
  async function shortageWhileOthersArePaid(
    f: ReturnType<typeof fixture>, publisher: TripleStoreAsyncLiftPublisher, walletId: string, refused: () => unknown, hours: number,
  ) {
    f.refuseByName.set('unregistered', refused);
    const { jobId } = await refuseOn(f, publisher, walletId, 'unregistered');
    const others: string[] = [];
    for (let minute = 0; minute < hours * 60; minute += 1) {
      if (minute % 10 === 0) others.push(await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: `other-${minute}` })));
      await publisher.processNext(walletId);
      await settle();
      f.clock.now += 60_000;
    }
    const jobs: Awaited<ReturnType<typeof publisher.getStatus>>[] = [];
    for (const other of others) jobs.push(await publisher.getStatus(other));
    return { jobId, others: jobs };
  }

  it.each([
    ['gas', () => refusedRegistration('0xNode')],
    ['the TRAC for the deposit', () => missingDeposit('0xNode')],
  ])('keeps the job while the primary wallet is short of %s, however many other jobs are paid for, and publishes it once', async (_name, refused) => {
    const f = fixture();
    f.fund('funded', 10_000n);
    const publisher = f.publisher({ maxRetries: 3 });
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId, others } = await shortageWhileOthersArePaid(f, publisher, 'funded', refused, 12);

    const waiting = await publisher.getStatus(jobId);
    expect(waiting).toMatchObject({ status: 'failed', failure: { code: 'insufficient_funds' }, retries: { retryCount: 0 } });
    expect(publisher.describeConfiguredRetryState(waiting!)).toMatchObject({ autoRetryEligible: true, waitingReason: 'backoff' });
    // Nothing of the job was sent, its attempts are few, and every other job was sent once.
    expect(f.sent.filter((name) => name === 'unregistered')).toEqual([]);
    expect(f.attempted.filter((name) => name === 'unregistered').length).toBeLessThanOrEqual(80);
    expect(others.map((job) => job?.status)).toEqual(others.map(() => 'finalized'));
    expect(f.sent).toHaveLength(others.length);

    f.refuseByName.clear();
    await pollEveryMinute(f, publisher, 'funded', (elapsed) => elapsed <= WALLET_FUNDING_COOLDOWN_MAX_MS);
    expect((await publisher.getStatus(jobId))?.status).toBe('finalized');
    expect(f.sent.filter((name) => name === 'unregistered')).toHaveLength(1);
  });

  it('says that TRAC is missing, and lets a queue wallet that lacks only the deposit go on with other jobs', async () => {
    const f = fixture();
    f.fund('0xnode', 10_000n);
    const publisher = f.publisher({ maxRetries: 3 });
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId, others } = await shortageWhileOthersArePaid(f, publisher, '0xnode', () => missingDeposit('0xNODE'), 6);

    const waiting = await publisher.getStatus(jobId);
    expect(waiting).toMatchObject({ status: 'failed', failure: { code: 'insufficient_funds' }, retries: { retryCount: 0 } });
    expect(waiting?.failure?.message).toContain('TRAC is missing. The registration deposit is 100.0 TRAC, and the wallet holds 0.0 TRAC.');
    // Each of the others is sent by that wallet as soon as it is there.
    expect(others.map((job) => job!.timestamps.broadcastAt)).toEqual(others.map((job) => job!.timestamps.acceptedAt));
  });

  it('ends a job whose registration is too expensive for a wallet that pays for other jobs', async () => {
    const f = fixture();
    f.fund('0xnode', 10_000n);
    const publisher = f.publisher({ maxRetries: 3 });
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    const { jobId } = await shortageWhileOthersArePaid(f, publisher, '0xnode', () => refusedRegistration('0xNODE'), 12);
    const ended = await publisher.getStatus(jobId);
    expect(ended).toMatchObject({ status: 'failed', failure: { code: 'insufficient_funds' }, retries: { retryCount: 3 } });
    expect(ended?.timestamps.nextRetryAt).toBeUndefined();
  });

  it('spends no retry for a refusal from before a restart, whatever was paid for since', async () => {
    const f = fixture();
    f.fund('funded', 10_000n);
    await stageKnowledgeAssetShareSnapshot({ store: f.store });
    f.refuseByName.set('unregistered', () => refusedRegistration('0xNode'));
    const before = f.publisher();
    const { jobId } = await refuseOn(f, before, 'funded', 'unregistered');
    f.clock.now += WALLET_FUNDING_COOLDOWN_BASE_MS;
    expect(await before.processNext('funded')).toMatchObject({ jobId, status: 'failed', retries: { retryCount: 0 } });

    const after = f.publisher();
    const other = await after.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'other' }));
    expect(await after.processNext('funded')).toMatchObject({ jobId: other, status: 'finalized' });
    f.clock.now += WALLET_FUNDING_COOLDOWN_MAX_MS;
    expect(await after.processNext('funded')).toMatchObject({ jobId, status: 'failed', retries: { retryCount: 0 } });
  });
});
