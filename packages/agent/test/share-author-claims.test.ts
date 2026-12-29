// SPDX-License-Identifier: Apache-2.0

/**
 * A sync carries the record of a share without the signatures that prove its
 * author. The name in it is kept as a claim: it can be shown, and it travels on
 * in the same form as before.
 *
 * This is about the name only. A sync brings in the content of a share as the
 * serving node holds it, also in the place of a share this node had from its
 * author, whose name is then a claim too.
 */
import { ethers } from 'ethers';
import { afterEach, describe, expect, it } from 'vitest';
import { peerIdFromPublicKey } from '@libp2p/peer-id';
import { publicKeyFromRaw } from '@libp2p/crypto/keys';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import {
  DKGPublisher,
  SHARE_AUTHOR_PREDICATE,
  SHARE_CLAIMED_AUTHOR_PREDICATE,
  SharedMemoryHandler,
  receivedShareAuthorRows,
} from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { encodeRootlessWorkspaceRequest, signedWorkspaceShare } from
  '../../publisher/test/_helpers/rootless-workspace.js';
import { operationIdentityKey } from '../src/sync/graph-scoped-swm-recovery.js';
import { recoverContextGraphSwm } from '../src/sync/requester/swm-recovery.js';
import {
  serializeResponderRow,
  serializedResponderRowByteLength,
} from '../src/sync/responder/row-serialization.js';
import { swmFixtures, type SwmShare } from './swm-descriptor-fixtures.js';
import { CG, MemorySnapshotStore, makeRecoveryDeps } from './_helpers/swm-recovery-fixture.js';
import { ctx } from './_helpers/sync-requester-fixtures.js';
import { makeSwmSyncHarness } from './_helpers/swm-sync-harness.js';

const AUTHOR = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const OTHER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const UAL = `did:dkg:hardhat:31337/${AUTHOR.address.toLowerCase()}/7`;
const did = (wallet: ethers.Wallet) => `did:dkg:agent:${wallet.address.toLowerCase()}`;
const { share, metaGraph } = swmFixtures(CG);

/** `share` with its author named as a node records it for a share it has the signature of. */
function by(wallet: ethers.Wallet, of: SwmShare): SwmShare {
  return {
    ...of,
    meta: of.meta.map((row) => (row.predicate === SHARE_AUTHOR_PREDICATE ? { ...row, object: did(wallet) } : row)),
  };
}

const own = by(AUTHOR, share({ version: 1, operationId: 'op-own', marker: 'one', ual: UAL }));
const served = by(AUTHOR, share({ version: 1, operationId: 'op-served', marker: 'one', ual: UAL }));

describe('the author named in a synced share record', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map((store) => store.close().catch(() => {}))); });

  function newStore(): OxigraphStore {
    const store = new OxigraphStore();
    stores.push(store);
    return store;
  }

  async function objects(store: OxigraphStore, predicate: string, subject = '?s'): Promise<string[]> {
    const result = await store.query(
      `SELECT DISTINCT ?o WHERE { GRAPH <${metaGraph}> { ${subject === '?s' ? subject : `<${subject}>`} <${predicate}> ?o } }`,
    );
    return result.type === 'bindings' ? result.bindings.map((row) => String(row['o'])).sort() : [];
  }

  /** `held` as the store holds it after the node applied or made it. */
  async function hold(store: OxigraphStore, held: SwmShare): Promise<void> {
    await store.insert(held.payload.map((quad) => ({ ...quad, graph: held.assertionGraph })));
    await store.insert([...held.meta]);
  }

  const lanes: Record<string, (store: OxigraphStore, from: SwmShare) => Promise<void>> = {
    'a sync of a public graph': async (store, from) => {
      await makeSwmSyncHarness({ ctx, contextGraphId: CG, store, served: from }).run();
    },
    'a recovery from the curator': async (store, from) => {
      const publicSnapshotStore = new MemorySnapshotStore();
      await publicSnapshotStore.putSnapshot({ digest: from.digest, quads: from.payload });
      const result = await recoverContextGraphSwm({ ...makeRecoveryDeps(store, [], from.meta), publicSnapshotStore });
      expect(result.completed).toBe(true);
    },
  };

  describe.each(Object.keys(lanes))('in %s', (lane) => {
    const sync = lanes[lane]!;

    it('is kept as a claim, with the content and the head of the share', async () => {
      const store = newStore();
      await sync(store, served);
      expect(await objects(store, SHARE_CLAIMED_AUTHOR_PREDICATE)).toEqual([did(AUTHOR)]);
      expect(await objects(store, SHARE_AUTHOR_PREDICATE)).toEqual([]);
      expect(await objects(store, 'http://dkg.io/ontology/shareOperationId', served.headSubject)).toEqual(['"op-served"']);
      expect(await store.hasGraph(served.assertionGraph)).toBe(true);
    });

    it.each([
      ['its author too', false],
      ['no agent', true],
    ])('stays a claim, also after a restart, when the record names this node\'s own peer id and %s', async (_name, peerOnly) => {
      const store = newStore();
      const keypair = await generateEd25519Keypair();
      const peer = `"${peerIdFromPublicKey(publicKeyFromRaw(keypair.publicKey)).toString()}"`;
      await store.insert([
        ['http://www.w3.org/1999/02/22-rdf-syntax-ns#type', 'https://dkg.network/ontology#Agent'],
        ['https://dkg.network/ontology#peerId', peer],
      ].map(([predicate, object]) => ({ subject: did(AUTHOR), predicate: predicate!, object: object!, graph: 'did:dkg:context-graph:agents' })));
      await sync(store, { ...served, meta: served.meta.map((row) => (
        row.predicate === 'http://dkg.io/ontology/publisherPeerId' || (peerOnly && row.predicate === SHARE_AUTHOR_PREDICATE) ? { ...row, object: peer } : row
      )) });
      const publisher = new DKGPublisher({ store, chain: new MockChainAdapter(), eventBus: new TypedEventBus(), keypair });
      expect(await publisher.migrateSwmAttributionToAgentDid()).toMatchObject({ rewritten: peerOnly ? 1 : 0, skipped: 0 });
      expect(await objects(store, SHARE_CLAIMED_AUTHOR_PREDICATE)).toEqual([did(AUTHOR)]);
      expect(await objects(store, SHARE_AUTHOR_PREDICATE)).toEqual([]);
    });

    it('leaves an own share under its known author when it comes back with another id', async () => {
      const store = newStore();
      await hold(store, own);
      await sync(store, served);
      expect(await objects(store, SHARE_AUTHOR_PREDICATE, own.operationSubject)).toEqual([did(AUTHOR)]);
      expect(await objects(store, 'http://dkg.io/ontology/shareOperationId', own.headSubject)).toEqual(['"op-own"']);
    });

    it('names the author of an own share that comes back with its own id', async () => {
      const store = newStore();
      await hold(store, own);
      await sync(store, own);
      // A recovery puts the curator's record in place of the stored one, a public sync adds to it.
      const known = await objects(store, SHARE_AUTHOR_PREDICATE, own.operationSubject);
      const claimed = await objects(store, SHARE_CLAIMED_AUTHOR_PREDICATE, own.operationSubject);
      expect([...new Set([...known, ...claimed])]).toEqual([did(AUTHOR)]);
    });

    it.each([
      ['a synced share', async (store: OxigraphStore) => sync(store, served)],
      ['a share stored before, without a mark', async (store: OxigraphStore) => hold(store, served)],
    ])('is no hindrance to the author\'s next version over %s', async (_name, prepare) => {
      const store = newStore();
      await prepare(store);
      const next = await signedWorkspaceShare(encodeRootlessWorkspaceRequest({
        contextGraphId: CG, agentAddress: AUTHOR.address, kaNumber: '7', kaUal: UAL, assertionVersion: '2',
        nquads: new TextEncoder().encode(`<urn:snap:two> <http://schema.org/status> "two" <did:dkg:context-graph:${CG}> .`),
        publisherPeerId: 'peer-source', shareOperationId: 'op-next', timestampMs: Date.now(),
      }), AUTHOR);
      expect(await new SharedMemoryHandler(store, new TypedEventBus()).handle(next, 'peer-source')).toMatchObject({ applied: true });
      expect(await objects(store, SHARE_AUTHOR_PREDICATE, `urn:dkg:share:${CG}:op-next`)).toEqual([did(AUTHOR)]);
    });

    it.each([
      ['only with the sync', async () => {}],
      ['from its author before the sync', hold],
    ])('leaves the author\'s latest share in place when an earlier one arrives after it, and the latest came %s', async (_name, before) => {
      const [earlierAt, latestAt] = [Date.now() - 60_000, Date.now() - 40_000];
      const latest = by(AUTHOR, share({ version: 1, operationId: 'op-latest', marker: 'latest', ual: UAL, sharedAt: new Date(latestAt) }));
      const store = newStore();
      await before(store, latest);
      await sync(store, latest);
      const earlier = await signedWorkspaceShare(encodeRootlessWorkspaceRequest({
        contextGraphId: CG, agentAddress: AUTHOR.address, kaNumber: '7', kaUal: UAL, assertionVersion: '1',
        nquads: new TextEncoder().encode(`<urn:snap:earlier> <http://schema.org/status> "earlier" <did:dkg:context-graph:${CG}> .`),
        publisherPeerId: 'peer-source', shareOperationId: 'op-earlier', timestampMs: earlierAt,
      }), AUTHOR);
      expect(await new SharedMemoryHandler(store, new TypedEventBus()).handle(earlier, 'peer-source'))
        .toMatchObject({ applied: false, reason: expect.stringContaining('CONFLICTING_KA_ASSERTION_VERSION') });
      expect(await objects(store, 'http://dkg.io/ontology/shareOperationId', latest.headSubject)).toEqual(['"op-latest"']);
    });
  });

  it('leaves a publisher\'s peer id and rows of other graphs as they are', () => {
    const rows: Quad[] = [
      { subject: 'urn:op', predicate: SHARE_AUTHOR_PREDICATE, object: '"12D3KooWPeer"', graph: metaGraph },
      { subject: 'urn:op', predicate: SHARE_AUTHOR_PREDICATE, object: did(AUTHOR), graph: `did:dkg:context-graph:${CG}/_meta` },
      { subject: 'urn:op', predicate: 'http://dkg.io/ontology/publisherPeerId', object: '"12D3KooWPeer"', graph: metaGraph },
    ];
    expect(receivedShareAuthorRows(rows)).toEqual(rows);
  });

  it('is served in the one form that every version reads', () => {
    const row = { s: 'urn:op', p: SHARE_AUTHOR_PREDICATE, o: did(AUTHOR), g: metaGraph };
    const claim = { ...row, p: SHARE_CLAIMED_AUTHOR_PREDICATE };
    expect(serializeResponderRow(claim)).toBe(serializeResponderRow(row));
    expect(serializedResponderRowByteLength(claim)).toBe(serializedResponderRowByteLength(row));
  });

  it('counts like the known name when two records are compared, and unlike another name', () => {
    const key = operationIdentityKey(own.meta);
    expect(key).not.toBeNull();
    expect(operationIdentityKey(receivedShareAuthorRows(served.meta))).toBe(key);
    expect(operationIdentityKey(receivedShareAuthorRows(by(OTHER, served).meta))).not.toBe(key);
  });
});
