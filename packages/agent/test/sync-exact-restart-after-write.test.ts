import { describe, expect, it } from 'vitest';
import {
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { SYNC_BYTE_BUDGET_PAGE_MODE, SYNC_PAGE_SIZE, SYNC_REQUEST_PAGE_SIZE } from '../src/dkg-agent-constants.js';
import type { SyncRequestEnvelope } from '../src/sync/auth/request-build.js';
import { MemorySyncCheckpointStore, type DurableManifestDigest, type DurableManifestPrefixDigest } from '../src/sync/checkpoint/state.js';
import { DURABLE_DATA_SYNC_SESSION_TTL_MS } from '../src/sync/durable-session.js';
import { fetchSyncPages } from '../src/sync/requester/page-fetch.js';
import { linesFromNquads, registerTestSyncHandler } from './_helpers/sync-responder.js';

const CONTEXT_GRAPH_ID = 'exact-restart-after-write';
const MANIFEST = `sha256:${'1'.repeat(64)}` as DurableManifestDigest;
const PREFIX = `sha256:${'2'.repeat(64)}` as DurableManifestPrefixDigest;
const REFUSAL = 'Sync session exact-graph plan expired: store revision changed before page completion';

function asset(index: number, rows: number): { ual: string; quads: Quad[] } {
  const ual = `did:dkg:hardhat:31337/0x00000000000000000000000000000000000000ab/${index}`;
  const graph = knowledgeAssetLayerGraphUri(
    CONTEXT_GRAPH_ID, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1),
  );
  const payload = Array.from({ length: rows }, (_, row): Quad => ({
    graph, subject: `urn:restart:${index}:${String(row).padStart(4, '0')}`, predicate: 'urn:value', object: `"${row}"`,
  }));
  const meta = generateGraphKnowledgeAssetMetadata({
    ual, contextGraphId: CONTEXT_GRAPH_ID, assertionGraph: graph, assertionVersion: '1',
    merkleRoot: computeFlatKCRootV10(payload, []), publisherPeerId: 'publisher', accessPolicy: 'public',
    timestamp: new Date(0), publicTripleCount: rows, privateTripleCount: 0,
  }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: {
    txHash: `0x${'11'.repeat(32)}`, batchId: BigInt(index), blockNumber: 1, blockTimestamp: 0,
    publisherAddress: '0x00000000000000000000000000000000000000ab', chainId: '31337',
  } } });
  return { ual, quads: [...meta, ...payload] };
}

async function servingNode(rows: number) {
  const store = new OxigraphStore();
  const wanted = asset(1, rows);
  await store.insert(wanted.quads);
  const { invoke } = registerTestSyncHandler(store, { syncPageSize: SYNC_PAGE_SIZE });
  const page = async (offset: number) => linesFromNquads(await invoke({
    contextGraphId: CONTEXT_GRAPH_ID, includeSharedMemory: false, phase: 'data', offset, limit: SYNC_PAGE_SIZE,
    pageMode: SYNC_BYTE_BUDGET_PAGE_MODE, pageRowsHint: SYNC_REQUEST_PAGE_SIZE,
    syncSessionId: 'one-session', assetUals: [wanted.ual],
  } satisfies SyncRequestEnvelope));
  return { store, page, publishAnother: (index: number) => store.insert(asset(index, 3).quads) };
}

describe('a node that publishes while it serves one asset', () => {
  it('confirms the end of an asset it has already sent, whatever it wrote since', async () => {
    const f = await servingNode(34);
    try {
      expect(await f.page(0)).toHaveLength(34);
      await f.publishAnother(2);
      expect(await f.page(34)).toEqual([]);
    } finally { await f.store.close(); }
  });

  it('serves the first page again under the same session after refusing a later one', async () => {
    const f = await servingNode(600);
    try {
      const first = await f.page(0);
      expect(first).toHaveLength(512);
      await f.publishAnother(2);
      await expect(f.page(512)).rejects.toThrow('store revision changed');
      expect(await f.page(0)).toEqual(first);
      expect(await f.page(512)).toHaveLength(88);
      expect(await f.page(600)).toEqual([]);
    } finally { await f.store.close(); }
  });
});

/** Stands in for a peer that refuses a session for good once its store has changed. */
function fetchFrom(peer: (offset: number, session: string) => string, retryAttempts = 1) {
  const sessions: Array<{ offset: number; session: string }> = [];
  const checkpointStore = new MemorySyncCheckpointStore();
  const fetch = () => fetchSyncPages({
    ctx: { kind: 'system', id: 'restart', startedAt: Date.now() } as never,
    remotePeerId: 'publishing-peer', contextGraphId: CONTEXT_GRAPH_ID, includeSharedMemory: false, phase: 'data',
    graphUri: 'urn:restart', assetUals: [asset(1, 1).ual, asset(2, 1).ual],
    deadline: Date.now() + 20_000, syncPageTimeoutMs: 5_000, syncRouterAttempts: 1,
    syncPageRetryAttempts: retryAttempts, syncPageSize: SYNC_REQUEST_PAGE_SIZE, syncDeniedResponse: '#DENIED',
    debugSyncProgress: false, protocolSync: '/test/sync', checkpointStore, forceFreshSession: false, manifestDigest: MANIFEST, manifestPrefixDigestAtOffset: () => PREFIX,
    buildSyncRequest: async (_cg, offset, _limit, _swm, _peer, _phase, _ref, _batch, session) => {
      sessions.push({ offset, session: session! });
      return new TextEncoder().encode(JSON.stringify({ offset, session }));
    },
    send: async (_peer, _protocol, bytes) => {
      const { offset, session } = JSON.parse(new TextDecoder().decode(bytes));
      return new TextEncoder().encode(peer(offset, session));
    },
    parseAndFilter: async text => {
      const quads = text.split('\n').map(subject => ({ graph: 'urn:restart', subject, predicate: 'urn:value', object: '"1"' }));
      return { quads, totalQuads: quads.length };
    },
    logWarn: () => {}, logInfo: () => {}, logDebug: () => {},
  });
  return { fetch, sessions, checkpointStore };
}

describe('a member that asks for selected assets again', () => {
  it('starts at the first row with a new session after a transfer broke off', async () => {
    const refused = new Set<string>();
    let publishing = true;
    const f = fetchFrom((offset, session) => {
      if (offset > 0 && publishing) refused.add(session);
      if (refused.has(session)) throw new Error('The stream has been reset');
      return offset === 0 ? 'urn:a\nurn:b' : '';
    });
    expect(await f.fetch()).toMatchObject({ completed: false, nextOffset: 2 });
    publishing = false;
    expect(await f.fetch()).toMatchObject({ completed: true, nextOffset: 2, responderSessionStartedFresh: true });
    expect(f.sessions.map(({ offset }) => offset)).toEqual([0, 2, 0, 2]);
  });

  it('asks again with a new session within one fetch when the peer says that the session has ended', async () => {
    const refused = new Set<string>();
    const f = fetchFrom((offset, session) => {
      if (refused.size === 0) refused.add(session);
      if (refused.has(session)) throw new Error(REFUSAL);
      return offset === 0 ? 'urn:a' : '';
    }, 2);
    expect(await f.fetch()).toMatchObject({ completed: true, nextOffset: 1 });
    expect(new Set(f.sessions.map(({ session }) => session)).size).toBe(2);
  });

  it('keeps the session of a transfer that goes on after its first asset', async () => {
    let broken = true;
    const f = fetchFrom(offset => {
      if (offset > 0 && broken) throw new Error('The stream has been reset');
      return offset === 0 ? 'urn:a' : '';
    });
    const { checkpointKey } = await f.fetch();
    const { session } = f.sessions[0]!;
    const now = Date.now();
    f.checkpointStore.setManifestBoundOffset(checkpointKey, 1, MANIFEST, now, PREFIX);
    f.checkpointStore.setResponderSession(checkpointKey, session, now + DURABLE_DATA_SYNC_SESSION_TTL_MS,
      now, MANIFEST, PREFIX, 1);
    broken = false;
    expect(await f.fetch()).toMatchObject({ completed: true, resumedFromOffset: 1, responderSessionStartedFresh: false });
    expect(f.sessions.at(-1)).toEqual({ offset: 1, session });
  });
});
