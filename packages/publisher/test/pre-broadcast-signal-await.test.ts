/**
 * GH#2270 PR-3 r2 — `DKGPublisher` must AWAIT `onBeforeBroadcast` before the transaction is sent.
 *
 * The recovery lane's whole safety argument is that the write-ahead is durable before anything can
 * be on the wire. The adapter awaits its `onBroadcast` hook, and its own row pins that — but the
 * publisher sits between the two, and if it merely fires the callback and moves on, the hook the
 * adapter awaits resolves immediately and the guarantee is gone with no visible symptom: the happy
 * path still passes, the record still usually lands, and only a crash in the widened window loses
 * a transaction.
 *
 * These drive the REAL publisher over a mock chain that reports when the send actually happened,
 * because that ordering is the only observable that distinguishes an awaited callback from a
 * fired-and-forgotten one.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { AsyncResource } from 'node:async_hooks';
import {
  MockChainAdapter,
  type PreBroadcastSignal,
  type OnChainPublishResult,
  type TxResult,
  type V10PublishParams,
  type V10UpdateKAParams,
} from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGPublisher } from '../src/dkg-publisher.js';
import { buildUpdateSeal, mockSealCtx, withSeal } from './_helpers/seal.js';

const PRODUCER = new ethers.Wallet(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
);
const AUTHOR = PRODUCER.address;
const KA_ID = (BigInt(AUTHOR) << 96n) | 7n;
const CG_ID = '42';
const DATA_GRAPH = `did:dkg:context-graph:${CG_ID}`;
const TX_HASH = `0x${'ab'.repeat(32)}`;
const NONCE = 19;

/**
 * A chain that fires the pre-broadcast hook with a known signal and records whether the "send"
 * happened afterwards. `sent` is the observable: it can only be false after the hook threw if the
 * publisher actually awaited it.
 */
class SignalRecordingChain extends MockChainAdapter {
  sent = false;
  hookSettled = false;
  /** r9 (3877850653) - order log for hook-vs-post-receipt-chain-op assertions. */
  readonly order: string[] = [];

  override async getLatestMerkleRootPublisher(kaId: bigint): Promise<string | null> {
    this.order.push('post-receipt-chain-op');
    return super.getLatestMerkleRootPublisher(kaId);
  }

  constructor() {
    super('mock:31337', AUTHOR);
  }

  override async getKnowledgeAssetOwner(kaId: bigint): Promise<string> {
    if (kaId === KA_ID) return ethers.getAddress(AUTHOR);
    return super.getKnowledgeAssetOwner(kaId);
  }

  override async updateKnowledgeCollectionV10(params: V10UpdateKAParams): Promise<TxResult> {
    await params.onBroadcast?.({ txHash: TX_HASH, nonce: NONCE });
    await params.onBroadcastAccepted?.({ txHash: TX_HASH, nonce: NONCE });
    this.hookSettled = true;
    this.sent = true;
    this.order.push('sent');
    return { success: true, hash: TX_HASH, blockNumber: 1 } as TxResult;
  }
}

async function publisherOver(chain: MockChainAdapter): Promise<{
  publisher: DKGPublisher;
  quads: Quad[];
  precomputedUpdateAttestation: Awaited<ReturnType<typeof buildUpdateSeal>>;
  store: OxigraphStore;
}> {
  const store = new OxigraphStore();
  const publisher = new DKGPublisher({
    store,
    chain,
    eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(),
    publisherPrivateKey: PRODUCER.privateKey,
    publisherNodeIdentityId: 1n,
  });
  const quads: Quad[] = [
    { subject: 'urn:atomic', predicate: 'http://schema.org/name', object: '"v2"', graph: DATA_GRAPH },
  ];
  const precomputedUpdateAttestation = await buildUpdateSeal({
    kaId: KA_ID,
    quads,
    author: PRODUCER,
    ctx: mockSealCtx(),
  });
  return { publisher, quads, precomputedUpdateAttestation, store };
}

describe('DKGPublisher awaits the pre-broadcast signal [GH#2270]', () => {
  it('rejects reentry before a send even when the adapter delivers the hook outside the pin context', async () => {
    const transport = new AsyncResource('rpc-test');
    const chain = new SignalRecordingChain();
    const send = chain.updateKnowledgeCollectionV10.bind(chain);
    chain.updateKnowledgeCollectionV10 = params => transport.runInAsyncScope(() => send(params));
    const { publisher, quads, precomputedUpdateAttestation } = await publisherOver(chain);
    await publisher.assertionCreate(CG_ID, 'held', AUTHOR);
    try {
      const pending = publisher.withPinnedAssertionPublish(CG_ID, 'held', AUTHOR, undefined, 'urn:asset:7', () =>
        publisher.update(KA_ID, {
          contextGraphId: CG_ID, quads, precomputedUpdateAttestation,
          onBeforeBroadcast: async () => { await publisher.assertionDiscard(CG_ID, 'held', AUTHOR); },
        }));
      await expect(pending).rejects.toMatchObject({ code: 'PUBLISH_CALLBACK_LOCK_CONFLICT' });
      expect(chain.sent).toBe(false);
      await publisher.assertionDiscard(CG_ID, 'held', AUTHOR);
    } finally { transport.emitDestroy(); }
  });

  it('forwards RPC acceptance for an update with its operation kind', async () => {
    const chain = new SignalRecordingChain();
    const { publisher, quads, precomputedUpdateAttestation } = await publisherOver(chain);
    const received: PreBroadcastSignal[] = [];

    await publisher.update(KA_ID, {
      contextGraphId: CG_ID,
      quads,
      precomputedUpdateAttestation,
      onBroadcastAccepted: (signal) => { received.push(signal); },
    });

    expect(received).toEqual([{ txHash: TX_HASH, nonce: NONCE, operationKind: 'update' }]);
  });

  it('a throwing onPublishConfirmed listener does not fail the update [GH#2359 r2]', async () => {
    // The update dispatch is its own invocation site after the transaction already succeeded:
    // its failure isolation needs its own regression row (r2 3877540275).
    const chain = new SignalRecordingChain();
    const { publisher, quads, precomputedUpdateAttestation } = await publisherOver(chain);

    const result = await publisher.update(KA_ID, {
      contextGraphId: CG_ID,
      quads,
      precomputedUpdateAttestation,
      onPublishConfirmed: () => { throw new Error('listener exploded'); },
    });

    expect(result.status).not.toBe('failed');
    expect(chain.sent).toBe(true);
  });

  it('an ASYNC-rejecting onPublishConfirmed listener does not fail the update or leak a rejection [GH#2359 r2]', async () => {
    const chain = new SignalRecordingChain();
    const { publisher, quads, precomputedUpdateAttestation } = await publisherOver(chain);

    const result = await publisher.update(KA_ID, {
      contextGraphId: CG_ID,
      quads,
      precomputedUpdateAttestation,
      onPublishConfirmed: async () => { throw new Error('async listener exploded'); },
    });

    expect(result.status).not.toBe('failed');
    expect(chain.sent).toBe(true);
    // Give a detached rejection a macrotask to surface if it was going to.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('fires onPublishConfirmed once for an update, before its post-receipt store writes [GH#2359 r1]', async () => {
    // Same contract as the publish path: one firing, the receipt hash the chain returned, and
    // fired before the update writes its quads locally — the sync-query capture inside the
    // listener is the timing oracle.
    const chain = new SignalRecordingChain();
    const { publisher, quads, precomputedUpdateAttestation, store } = await publisherOver(chain);
    const QUAD_QUERY = 'SELECT ?o WHERE { GRAPH ?g { ?s <http://schema.org/name> ?o } }';
    const confirmations: Array<{ txHash: string; at: ReturnType<typeof store.query> }> = [];

    await publisher.update(KA_ID, {
      contextGraphId: CG_ID,
      quads,
      precomputedUpdateAttestation,
      onPublishConfirmed: (confirmation) => {
        chain.order.push('confirmed');
        confirmations.push({ txHash: confirmation.txHash, at: store.query(QUAD_QUERY) });
      },
    });

    expect(confirmations.map((c) => c.txHash)).toEqual([TX_HASH]);
    // r9 (3877850653) - the hook precedes the update path's first post-receipt chain
    // operation (the latest-publisher lookup), anchored on the send marker (the lookups also
    // run pre-broadcast).
    const afterSend = chain.order.slice(chain.order.indexOf('sent') + 1);
    expect(afterSend[0]).toBe('confirmed');
    expect(afterSend).toContain('post-receipt-chain-op');
    const before = await confirmations[0].at;
    expect(before.type).toBe('bindings');
    if (before.type === 'bindings') expect(before.bindings).toEqual([]);
    const after = await store.query(QUAD_QUERY);
    expect(after.type).toBe('bindings');
    if (after.type === 'bindings') expect(after.bindings.length).toBeGreaterThanOrEqual(1);
  });

  it('delivers the adapter signal verbatim, before the send', async () => {
    const chain = new SignalRecordingChain();
    const { publisher, quads, precomputedUpdateAttestation } = await publisherOver(chain);
    const received: PreBroadcastSignal[] = [];
    let sentWhenSignalled = true;

    await publisher.update(KA_ID, {
      contextGraphId: CG_ID,
      quads,
      precomputedUpdateAttestation,
      onBeforeBroadcast: (signal) => {
        received.push(signal);
        sentWhenSignalled = chain.sent;
      },
    });

    expect(received).toEqual([{ txHash: TX_HASH, nonce: NONCE, operationKind: 'update' }]);
    // The signal arrived while the transaction was still unsent — that is what "write-ahead" means.
    expect(sentWhenSignalled).toBe(false);
    expect(chain.sent).toBe(true);
  });

  it('does not send when the signal handler REJECTS', async () => {
    // The mutation this row exists for: dropping the `await` turns the rejection into an unhandled
    // one and the publish sails past it, so `sent` flips to true and the transaction goes out with
    // nothing durable recording it.
    const chain = new SignalRecordingChain();
    const { publisher, quads, precomputedUpdateAttestation } = await publisherOver(chain);

    // This mock invokes the hook directly, so the rejection escapes as a throw; the real EVM
    // adapter rewraps it as `chain:writeahead hook failed before ... broadcast`. Either way the
    // load-bearing assertion is the same one: nothing was sent.
    await expect(publisher.update(KA_ID, {
      contextGraphId: CG_ID,
      quads,
      precomputedUpdateAttestation,
      onBeforeBroadcast: async () => {
        await Promise.resolve();
        throw new Error('could not persist the write-ahead');
      },
    })).rejects.toThrow(/could not persist the write-ahead/);

    expect(chain.sent).toBe(false);
  });

  it('runs no fallible instrumentation between the durable record and the send', async () => {
    // GH#2270 PR-3 r4 — the UPDATE-branch mirror of the publish-path row below. Both signing
    // paths now consume the ONE `createWriteAheadHook`, and this row is what fails if the update
    // branch ever regrows its own copy with the durable callback ahead of the phases: a rejecting
    // `onPhase` listener must abort the broadcast with NEITHER the durable record written NOR the
    // send attempted, so the record and the wire always agree.
    const chain = new SignalRecordingChain();
    const { publisher, quads, precomputedUpdateAttestation } = await publisherOver(chain);
    let recorded = false;

    await publisher.update(KA_ID, {
      contextGraphId: CG_ID,
      quads,
      precomputedUpdateAttestation,
      onBeforeBroadcast: () => { recorded = true; },
      onPhase: (phase, status) => {
        // PR #2300 r3 (3811569451) — reject on the LAST fallible phase before the durable
        // boundary, not on the first hash-bearing one. Throwing at `chain:txsigned:` aborted so
        // early that the row passed under ANY ordering, including the unsafe one this claims to
        // forbid (durable callback moved ahead of `chain:writeahead:start`). Letting the hash
        // phases through and rejecting exactly here is what makes the row discriminate.
        if (phase === 'chain:writeahead' && status === 'start') throw new Error('a listener blew up');
      },
    }).catch(() => undefined);

    // Neither happened: the throw came before anything durable was written.
    expect(recorded).toBe(false);
    expect(chain.sent).toBe(false);
    // The load-bearing invariant, stated as the pair that must never disagree.
    expect(recorded).toBe(chain.sent);
  });

  it('does not send when the handler is still in flight', async () => {
    // A handler that never settles must block the send outright rather than let it race ahead.
    const chain = new SignalRecordingChain();
    const { publisher, quads, precomputedUpdateAttestation } = await publisherOver(chain);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const running = publisher.update(KA_ID, {
      contextGraphId: CG_ID,
      quads,
      precomputedUpdateAttestation,
      onBeforeBroadcast: () => gate,
    }).catch(() => undefined);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(chain.sent).toBe(false);

    release();
    await running;
    expect(chain.sent).toBe(true);
  });
});

/**
 * The PUBLISH bridge, not the update one. Both signing paths carry the same write-ahead ordering,
 * and until now only `update` was covered — a regression on the publish side would have shipped
 * green.
 */
class PublishSignalRecordingChain extends MockChainAdapter {
  sent = false;
  /** r9 (3877850653) - order log for hook-vs-post-receipt-chain-op assertions. */
  readonly order: string[] = [];

  override async getDKGKnowledgeAssetsAddress(): Promise<string> {
    this.order.push('post-receipt-chain-op');
    return super.getDKGKnowledgeAssetsAddress();
  }

  constructor() {
    super('mock:31337', AUTHOR);
  }

  override async createKnowledgeAssets(params: V10PublishParams): Promise<OnChainPublishResult> {
    await params.onBroadcast?.({ txHash: TX_HASH, nonce: NONCE });
    await params.onBroadcastAccepted?.({ txHash: TX_HASH, nonce: NONCE });
    this.sent = true;
    // The marker lands AFTER the super call: the mock builds its result with its own internal
    // address lookup, and the boundary under test is the RECEIPT RETURN, not the send.
    const result = await super.createKnowledgeAssets(params);
    this.order.push('sent');
    return result;
  }
}

async function publishOver(
  chain: PublishSignalRecordingChain,
  store: OxigraphStore = new OxigraphStore(),
): Promise<DKGPublisher> {
  chain.minimumRequiredSignatures = 0;
  return new DKGPublisher({
    store,
    chain,
    eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(),
    publisherPrivateKey: PRODUCER.privateKey,
    publisherNodeIdentityId: 1n,
  });
}

async function publishArgs() {
  return withSeal({
    contextGraphId: CG_ID,
    quads: [
      { subject: 'urn:atomic', predicate: 'http://schema.org/name', object: '"v1"', graph: '' },
    ] as Quad[],
    publisherPeerId: 'peer-1',
    // The publisher refuses an on-chain publish with no ACKs collected, and the mock accepts any
    // signature (minimumRequiredSignatures = 0). One stub ACK is what carries the publish far
    // enough to reach the chain at all — the POSITIVE CONTROL row below is what proves it does.
    v10ACKProvider: async () => [{
      peerId: 'peer-core-1',
      signatureR: new Uint8Array(32),
      signatureVS: new Uint8Array(32),
      nodeIdentityId: 1n,
    }],
  }, PRODUCER, mockSealCtx());
}

describe('DKGPublisher.publish awaits the pre-broadcast signal [GH#2270]', () => {
  it('prevents an ordinary wallet hook waiting on a pinned lifecycle from a separate task', async () => {
    const chain = new PublishSignalRecordingChain();
    const publisher = await publishOver(chain);
    const transport = new AsyncResource('independent-rpc');
    const create = chain.createKnowledgeAssets.bind(chain);
    chain.createKnowledgeAssets = params => transport.runInAsyncScope(() => create(params));
    await publisher.assertionCreate(CG_ID, 'other', AUTHOR);
    let entered!: () => void;
    const callback = new Promise<void>(resolve => { entered = resolve; });
    let resume!: () => void;
    const pinned = new Promise<void>(resolve => { resume = resolve; });
    const mint = publisher.publish({
      ...(await publishArgs()),
      onBeforeBroadcast: async () => {
        entered();
        await pinned;
        await publisher.assertionDiscard(CG_ID, 'other', AUTHOR);
      },
    });
    try {
      await callback;
      await publisher.withPinnedAssertionPublish(CG_ID, 'other', AUTHOR, undefined, 'urn:asset:8', async () => {
        resume();
        await expect(mint).rejects.toMatchObject({ code: 'PUBLISH_CALLBACK_LOCK_CONFLICT' });
      });
      expect(chain.sent).toBe(false);
      await publisher.assertionDiscard(CG_ID, 'other', AUTHOR);
    } finally { resume(); transport.emitDestroy(); }
  });

  it.each(['create', 'update'])('does not wait on a second asset from an accepted %s notification', async kind => {
    const chain = kind === 'create' ? new PublishSignalRecordingChain() : new SignalRecordingChain();
    const { publisher, quads, precomputedUpdateAttestation } = await publisherOver(chain);
    await publisher.assertionCreate(CG_ID, 'other', AUTHOR);
    let entered!: () => void;
    const accepted = new Promise<void>(resolve => { entered = resolve; });
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let conflict: unknown;
    const onBroadcastAccepted = async () => {
      entered();
      await gate;
      try { await publisher.assertionDiscard(CG_ID, 'other', AUTHOR); }
      catch (error) { conflict = error; }
    };
    const sent = kind === 'create'
      ? publisher.publish({ ...(await publishArgs()), onBroadcastAccepted })
      : publisher.update(KA_ID, { contextGraphId: CG_ID, quads, precomputedUpdateAttestation, onBroadcastAccepted });
    await accepted;
    await publisher.withPinnedAssertionPublish(CG_ID, 'other', AUTHOR, undefined, 'urn:asset:8', async () => {
      resume();
      await sent;
      expect(conflict).toMatchObject({ code: 'PUBLISH_CALLBACK_LOCK_CONFLICT' });
    });
    expect(chain.sent).toBe(true);
    await publisher.assertionDiscard(CG_ID, 'other', AUTHOR);
  }, 5000);

  it('forwards RPC acceptance for a create with its operation kind', async () => {
    const chain = new PublishSignalRecordingChain();
    const publisher = await publishOver(chain);
    const received: PreBroadcastSignal[] = [];

    await publisher.publish({
      ...(await publishArgs()),
      onBroadcastAccepted: (signal) => { received.push(signal); },
    });

    expect(received).toEqual([{ txHash: TX_HASH, nonce: NONCE, operationKind: 'create' }]);
  });

  it('fires onPublishConfirmed once with the receipt hash the chain returned [GH#2359]', async () => {
    // The receipt-confirmed scheduling hint: exactly one firing, carrying the on-chain
    // result's transaction hash — the hash a reconciler must validate against persisted
    // write-ahead evidence before proving the transaction itself.
    const chain = new PublishSignalRecordingChain();
    const publisher = await publishOver(chain);
    const confirmations: Array<{ txHash: string }> = [];

    const result = await publisher.publish({
      ...(await publishArgs()),
      onPublishConfirmed: (confirmation) => { confirmations.push(confirmation); },
    });

    expect(result.status).not.toBe('failed');
    expect(confirmations).toEqual([{ txHash: result.onChainResult?.txHash }]);
  });

  it('fires onPublishConfirmed BEFORE the local post-receipt store writes [GH#2359 r1]', async () => {
    // The hook's whole value is timing: it must fire at the receipt, not after the local tail.
    // OxigraphStore.query executes the native query synchronously before its first await, so a
    // query promise captured INSIDE the listener reads the store as it stood at fire time —
    // the published quad must not be there yet, and must be there once publish() returns.
    const chain = new PublishSignalRecordingChain();
    const store = new OxigraphStore();
    const publisher = await publishOver(chain, store);
    const QUAD_QUERY = 'SELECT ?o WHERE { GRAPH ?g { ?s <http://schema.org/name> ?o } }';
    const atFire: Array<ReturnType<typeof store.query>> = [];

    await publisher.publish({
      ...(await publishArgs()),
      onPublishConfirmed: () => {
        chain.order.push('confirmed');
        atFire.push(store.query(QUAD_QUERY));
      },
    });

    expect(atFire).toHaveLength(1);
    // r9 (3877850653) - the hook also precedes the FIRST post-receipt chain operation
    // (the knowledge-assets address lookup): a regression parking the hint behind a slow RPC
    // cannot stay green on store-order alone. The lookups also run pre-broadcast, so the
    // ordering is anchored on the send marker.
    const afterSend = chain.order.slice(chain.order.indexOf('sent') + 1);
    expect(afterSend[0]).toBe('confirmed');
    expect(afterSend).toContain('post-receipt-chain-op');
    const before = await atFire[0];
    expect(before.type).toBe('bindings');
    if (before.type === 'bindings') expect(before.bindings).toEqual([]);
    const after = await store.query(QUAD_QUERY);
    expect(after.type).toBe('bindings');
    if (after.type === 'bindings') expect(after.bindings.length).toBeGreaterThanOrEqual(1);
  });

  it('an ASYNC-rejecting onPublishConfirmed listener does not fail the publish or leak a rejection [GH#2359 r1]', async () => {
    // An async listener is assignable to the hook; its rejection settles after the sync
    // try/catch has exited, so the dispatch must consume it (r1 3877430465) — vitest turns any
    // escaped unhandled rejection into a failure of this file.
    const chain = new PublishSignalRecordingChain();
    const publisher = await publishOver(chain);

    const result = await publisher.publish({
      ...(await publishArgs()),
      onPublishConfirmed: async () => { throw new Error('async listener exploded'); },
    });

    expect(result.status).not.toBe('failed');
    expect(chain.sent).toBe(true);
    // Give a detached rejection a macrotask to surface if it was going to.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('a throwing onPublishConfirmed listener does not fail the publish [GH#2359]', async () => {
    // Scheduling-only and non-fail-closed: by the time the hint fires the transaction is
    // already mined — a listener failure must never surface into the publish outcome.
    const chain = new PublishSignalRecordingChain();
    const publisher = await publishOver(chain);

    const result = await publisher.publish({
      ...(await publishArgs()),
      onPublishConfirmed: () => { throw new Error('listener exploded'); },
    });

    expect(result.status).not.toBe('failed');
    expect(chain.sent).toBe(true);
  });

  it('publishFromSharedMemory forwards onPublishConfirmed to publish() as the same reference [GH#2359 r12]', async () => {
    // r12 (3878010163) - this public entry point built its inner options field by field and
    // silently dropped the new hook. The row pins FORWARDING IDENTITY at the publish() seam
    // (the changed code): the inner call must receive the exact caller-supplied function.
    // Firing-with-receipt semantics are already pinned by the publish()-level rows above, so
    // publish() itself is spy-stubbed and the shared-memory read path is fed one staged quad.
    const chain = new PublishSignalRecordingChain();
    const store = new OxigraphStore();
    const publisher = await publishOver(chain, store);
    const gm = new GraphManager(store);
    await store.insert([{
      subject: 'urn:sm:entity',
      predicate: 'http://schema.org/name',
      object: '"from shared memory"',
      graph: gm.sharedMemoryUri(CG_ID),
    }]);

    const hook = () => {};
    let forwarded: unknown = 'unset';
    (publisher as unknown as { publish: (o: { onPublishConfirmed?: unknown }) => Promise<unknown> }).publish =
      async (options: { onPublishConfirmed?: unknown }) => {
        forwarded = options.onPublishConfirmed;
        return { status: 'confirmed', merkleRoot: new Uint8Array(32), kaManifest: [] };
      };

    await publisher.publishFromSharedMemory(CG_ID, 'all', { onPublishConfirmed: hook });
    expect(forwarded).toBe(hook);
  });

  it('POSITIVE CONTROL: a plain publish reaches the chain and fires the signal', async () => {
    // Without this, every row below could pass vacuously by never reaching the adapter at all.
    const chain = new PublishSignalRecordingChain();
    const publisher = await publishOver(chain);
    const received: PreBroadcastSignal[] = [];

    const result = await publisher.publish({ ...(await publishArgs()), onBeforeBroadcast: (sig) => { received.push(sig); } });

    expect(result.status).not.toBe('failed');
    expect(chain.sent).toBe(true);
    expect(received).toEqual([{ txHash: TX_HASH, nonce: NONCE, operationKind: 'create' }]);
  });

  it('does not send when the signal handler is still in flight', async () => {
    const chain = new PublishSignalRecordingChain();
    const publisher = await publishOver(chain);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const running = publisher.publish({
      ...(await publishArgs()),
      onBeforeBroadcast: () => gate,
    }).catch(() => undefined);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(chain.sent).toBe(false);

    release();
    await running;
    expect(chain.sent).toBe(true);
  });

  it('does not send when the signal handler REJECTS', async () => {
    const chain = new PublishSignalRecordingChain();
    const publisher = await publishOver(chain);

    await publisher.publish({
      ...(await publishArgs()),
      onBeforeBroadcast: async () => {
        await Promise.resolve();
        throw new Error('could not persist the write-ahead');
      },
    }).catch(() => undefined);

    expect(chain.sent).toBe(false);
  });

  it('runs no fallible instrumentation between the durable record and the send', async () => {
    // The ordering hole. `onPhase` is caller-supplied and awaited, so a rejecting listener aborts
    // the broadcast. When the durable callback ran FIRST, that abort left a persisted 'broadcast'
    // for a transaction that was never sent — the exact phantom the write-ahead exists to prevent,
    // reintroduced by instrumentation. The record and the send must agree.
    const chain = new PublishSignalRecordingChain();
    const publisher = await publishOver(chain);
    let recorded = false;

    await publisher.publish({
      ...(await publishArgs()),
      onBeforeBroadcast: () => { recorded = true; },
      onPhase: (phase, status) => {
        // PR #2300 r3 (3811569451) — reject on the LAST fallible phase before the durable
        // boundary, not on the first hash-bearing one. Throwing at `chain:txsigned:` aborted so
        // early that the row passed under ANY ordering, including the unsafe one this claims to
        // forbid (durable callback moved ahead of `chain:writeahead:start`). Letting the hash
        // phases through and rejecting exactly here is what makes the row discriminate.
        if (phase === 'chain:writeahead' && status === 'start') throw new Error('a listener blew up');
      },
    }).catch(() => undefined);

    // Neither happened: the throw came before anything durable was written.
    expect(recorded).toBe(false);
    expect(chain.sent).toBe(false);
    // The load-bearing invariant, stated as the pair that must never disagree.
    expect(recorded).toBe(chain.sent);
  });
});
