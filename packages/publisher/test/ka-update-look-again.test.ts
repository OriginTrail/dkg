import { beforeEach, describe, expect, it } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  LOOK_AGAIN_MAX_WAITING,
  LOOK_AGAIN_MAX_WAITING_PER_SENDER,
  MemoryLayer,
  TypedEventBus,
  createGraphKnowledgeAssetScope,
  encodeKAUpdateRequest,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { RpcRequestGovernor, activeRpcRequestContext, type ChainAdapter, type KAUpdateVerification } from '@origintrail-official/dkg-chain';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { UpdateHandler, computeFlatKCRootV10 } from '../src/index.js';

const CG = 'update-look-again';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const PUBLISHER = '0x2222222222222222222222222222222222222222';
const UAL = `did:dkg:otp:20430/${AUTHOR}/7`;
const KA_ID = (BigInt(AUTHOR) << 96n) | 7n;
const META = `did:dkg:context-graph:${CG}/_meta`;
const DKG = 'http://dkg.io/ontology/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const vmGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(UAL, '2'));

const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('UpdateHandler and a chain endpoint that is behind', () => {
  let store: OxigraphStore;
  let handler: UpdateHandler;
  let start: number;
  /** What the chain says about a transaction, and how long after the start our endpoints show it. */
  let chain: Map<string, KAUpdateVerification & { visibleAfterMs: number }>;
  let looks: Map<string, number>;
  /** What a look costs besides; the tests change it. */
  let ask: () => Promise<void>;

  beforeEach(async () => {
    store = new OxigraphStore();
    chain = new Map();
    looks = new Map();
    ask = async () => {};
    start = Date.now();
    handler = new UpdateHandler(store, {
      chainId: 'otp:20430',
      verifyKAUpdate: async (txHash: string) => {
        looks.set(txHash, (looks.get(txHash) ?? 0) + 1);
        await ask();
        const { visibleAfterMs, ...known } = chain.get(txHash) ?? { visibleAfterMs: Infinity, verified: false };
        return Date.now() - start >= visibleAfterMs ? known : { verified: false, receiptPending: true };
      },
      getKAContextGraphId: async () => 42n,
    } as unknown as ChainAdapter, new TypedEventBus(), {
      knownBatchContextGraphs: new Map([[KA_ID.toString(), CG]]),
      resolveOnChainCgId: async () => '42',
    });
    await store.insert([
      { subject: UAL, predicate: `${DKG}contentScopeVersion`, object: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"^^<${XSD}integer>`, graph: META },
      { subject: UAL, predicate: `${DKG}assertionVersion`, object: `"1"^^<${XSD}integer>`, graph: META },
      { subject: UAL, predicate: `${DKG}accessPolicy`, object: '"public"', graph: META },
    ]);
  });

  /** The announcement of `version`, sent in transaction `tx`, which our endpoints show after `visibleAfterMs`. */
  function update(tx: string, version: number, visibleAfterMs: number): Uint8Array {
    const root = computeFlatKCRootV10([{ subject: 'urn:asset', predicate: 'urn:version', object: `"${version}"`, graph: '' }], []);
    chain.set(tx, {
      visibleAfterMs, verified: true, onChainMerkleRoot: root, blockNumber: 20 + version, txIndex: 0, merkleRootCount: BigInt(version),
    });
    return encodeKAUpdateRequest({
      contextGraphId: CG, batchId: KA_ID, manifest: [], publisherPeerId: 'peer', publisherAddress: PUBLISHER,
      nquads: new TextEncoder().encode(`<urn:asset> <urn:version> "${version}" <${vmGraph}> .`),
      txHash: tx, blockNumber: 20 + version, newMerkleRoot: root, timestampMs: 1,
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: UAL, assertionVersion: String(version),
      publicTripleCount: 1, privateTripleCount: 0,
    });
  }
  async function heldVersions(): Promise<unknown[]> {
    const found = await store.query(`SELECT ?o WHERE { GRAPH <${vmGraph}> { ?s <urn:version> ?o } }`);
    return found.type === 'bindings' ? found.bindings.map((row) => row['o']) : [];
  }

  it.each([[0, 1], [300, 2], [800, 3], [1_700, 4]])(
    'applies an update that becomes visible after %i ms with look %i', async (visibleAfterMs, expectedLooks) => {
      await handler.handle(update(hash(1), 2, visibleAfterMs), 'peer');
      expect(await heldVersions()).toEqual(['"2"']);
      expect(looks.get(hash(1))).toBe(expectedLooks);
    });

  it('drops an update that stays invisible after three more looks', async () => {
    await handler.handle(update(hash(1), 2, Infinity), 'peer');
    expect(await heldVersions()).toEqual([]);
    expect(looks.get(hash(1))).toBe(4);
  });

  it('does not ask again about an update that the chain refuses', async () => {
    const message = update(hash(1), 2, 0);
    chain.set(hash(1), { visibleAfterMs: 0, verified: false });
    await handler.handle(message, 'peer');
    await pause(700);
    expect(await heldVersions()).toEqual([]);
    expect(looks.get(hash(1))).toBe(1);
  });

  it('looks up a waiting message once, but another message about the same transaction too', async () => {
    const message = update(hash(1), 2, 300);
    const waiting = handler.handle(message, 'peer');
    await pause(100);
    await handler.handle(message.slice(), 'another-peer');
    expect(looks.get(hash(1))).toBe(1);
    // Someone else's message with the same transaction and other content must not take the place of the real one.
    const other = handler.handle(update(hash(1), 9, 300), 'another-peer');
    update(hash(1), 2, 300);
    await Promise.all([waiting, other]);
    expect(await heldVersions()).toEqual(['"2"']);
    expect(looks.get(hash(1))).toBe(4);
  });

  it('lets only one of two equal messages wait that arrive together', async () => {
    const message = update(hash(1), 2, 300);
    await Promise.all([handler.handle(message, 'peer'), handler.handle(message, 'peer')]);
    expect(await heldVersions()).toEqual(['"2"']);
    expect(looks.get(hash(1))).toBe(3);
  });

  it('bounds the looks for many made-up transactions and still applies a real update meanwhile', async () => {
    const count = LOOK_AGAIN_MAX_WAITING + 20;
    const madeUp = Promise.all(Array.from({ length: count }, (_, i) => handler.handle(update(hash(100 + i), 3, Infinity), `peer-${i % 13}`)));
    await handler.handle(update(hash(1), 2, 0), 'peer');
    expect(Date.now() - start).toBeLessThan(500);
    expect(await heldVersions()).toEqual(['"2"']);
    await madeUp;
    const total = [...looks.values()].reduce((sum, n) => sum + n, 0);
    expect(total).toBe(1 + count + 3 * LOOK_AGAIN_MAX_WAITING);
  });

  it('still looks again for others when one sender announces many made-up transactions', async () => {
    const madeUp = Array.from({ length: LOOK_AGAIN_MAX_WAITING }, (_, i) => handler.handle(update(hash(100 + i), 3, Infinity), 'one-peer'));
    await pause(20);
    await handler.handle(update(hash(1), 2, 300), 'publisher');
    expect(await heldVersions()).toEqual(['"2"']);
    await Promise.all(madeUp);
    const total = [...looks.values()].reduce((sum, n) => sum + n, 0);
    expect(total).toBe(2 + LOOK_AGAIN_MAX_WAITING + 3 * LOOK_AGAIN_MAX_WAITING_PER_SENDER);
  });

  it('asks again in the background class of the request budget only', async () => {
    const classes: string[] = [];
    ask = async () => { classes.push(activeRpcRequestContext().requestClass); };
    await handler.handle(update(hash(1), 2, 800), 'peer');
    expect(classes).toEqual(['foreground', 'background', 'background']);
  });

  it('keeps the node\'s own requests quick while others announce made-up transactions', async () => {
    const governor = new RpcRequestGovernor({ startupJitterMs: 0 });
    ask = async () => { for (let i = 0; i < 2; i += 1) await governor.acquireActiveRequest(); };
    const madeUp: Promise<void>[] = [];
    // Four a second for three seconds, each from a sender of its own.
    const sending = (async () => {
      for (let i = 0; i < 12; i += 1) {
        madeUp.push(handler.handle(update(hash(100 + i), 3, Infinity), `peer-${i}`));
        await pause(250);
      }
    })();
    await pause(2_900);
    const asked = Date.now();
    for (let i = 0; i < 12; i += 1) await governor.acquire('foreground');
    // In the class of the node's own requests, the looks take the whole budget, and these wait for seconds.
    expect(Date.now() - asked).toBeLessThan(1_500);
    await sending;
    handler.endWaits();
    await Promise.all(madeUp);
  });

  it('keeps the newer of two updates when the older one becomes visible later', async () => {
    const older = handler.handle(update(hash(1), 2, 700), 'peer');
    await handler.handle(update(hash(2), 3, 0), 'peer');
    expect(await heldVersions()).toEqual(['"3"']);
    await older;
    expect(looks.get(hash(1))).toBe(3);
    expect(await heldVersions()).toEqual(['"3"']);
  });

  it('ends a wait at shutdown, also for a message whose first look still ran', async () => {
    const waiting = handler.handle(update(hash(1), 2, 300), 'peer');
    await pause(50);
    const arriving = handler.handle(update(hash(2), 3, 300), 'peer');
    handler.endWaits();
    await Promise.all([waiting, arriving]);
    expect(Date.now() - start).toBeLessThan(400);
    await pause(600);
    expect([...looks.values()]).toEqual([1, 1]);
    expect(await heldVersions()).toEqual([]);
    // Also a look that waits for its turn in the request budget.
    ask = () => new Promise((_resolve, reject) => {
      const { signal } = activeRpcRequestContext();
      if (signal) signal.addEventListener('abort', () => reject(signal.reason));
      else _resolve();
    });
    const queued = handler.handle(update(hash(5), 5, Infinity), 'peer');
    await pause(600);
    expect(looks.get(hash(5))).toBe(2);
    handler.endWaits();
    await queued;
    ask = async () => {};
    // The same handler serves the agent's next start.
    await handler.handle(update(hash(3), 4, Date.now() - start + 200), 'peer');
    expect(await heldVersions()).toEqual(['"4"']);
  });
});
