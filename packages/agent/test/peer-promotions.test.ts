import { markCoreTrustedGraph } from '../src/public-snapshot-evidence.js';
import { QueryAccessDeniedError, toAgentDid } from '@origintrail-official/dkg-core';
import * as live from '../src/rfc64/catalog-live-seals-v1.js';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { expect, it, vi } from 'vitest';
import * as heads from '../src/rfc64/catalog-operational-applied-heads-v1.js';
import * as catalogs from '../src/rfc64/applied-catalog-authority-transition-v1.js';
import * as seals from '../src/rfc64/catalog-seal-read-v1.js';
import { readPeerPromotionPage, readPeerPromotions, peerPromotionQuery, withCatalogRefresh } from '../src/rfc64/catalog-promotion-activity.js';

const receipts = vi.hoisted(() => vi.fn((): unknown[] => []));
vi.mock('@origintrail-official/dkg-publisher', async importOriginal => ({
  ...await importOriginal<typeof import('@origintrail-official/dkg-publisher')>(), verifiedPromotionEvidence: receipts,
}));

it('credits a live signed share but requires matching gossip after trusted replay', async () => {
  const actual = await vi.importActual<typeof import('@origintrail-official/dkg-publisher')>('@origintrail-official/dkg-publisher');
  const { encodeRootlessWorkspaceRequest } = await import('../../publisher/test/_helpers/rootless-workspace.js');
  const { ethers } = await import('ethers');
  const { TypedEventBus, computeGossipSigningPayload, contextGraphDataUri, decodeWorkspacePublishRequest,
    encodeEncryptedWorkspacePayload, encodeGossipEnvelope, encryptWorkspacePayload, generateWorkspaceRecipientEncryptionKey,
    GOSSIP_ENVELOPE_VERSION, GOSSIP_TYPE_WORKSPACE_PUBLISH } = await import('@origintrail-official/dkg-core');
  const contextGraphId = 'peer-promotion-test';
  const publisherPeerId = '12D3KooWAgentGateRefreshPeer';
  const recipient = ethers.Wallet.createRandom();
  const signer = ethers.Wallet.createRandom();
  const did = 'did:dkg:agent:' + recipient.address;
  const key = generateWorkspaceRecipientEncryptionKey(did, did + '#test-x25519');
  const shareOperationId = 'signed-test';
  const signedAt = async (time: number) => {
    const request = encodeRootlessWorkspaceRequest({
      contextGraphId, publisherPeerId, shareOperationId, timestampMs: time,
      nquads: new TextEncoder().encode(`<urn:test:entity> <http://schema.org/name> "live" <${contextGraphDataUri(contextGraphId)}> .`),
    });
    const { operationId, timestampMs, subGraphName } = decodeWorkspacePublishRequest(request);
    const payload = encodeEncryptedWorkspacePayload(await encryptWorkspacePayload({
      contextGraphId, senderIdentity: 'did:dkg:agent:' + signer.address, operationId: operationId || shareOperationId,
      shareOperationId, timestampMs, subGraphName, plaintext: request, recipients: [key],
    }));
    const timestamp = new Date().toISOString();
    const type = GOSSIP_TYPE_WORKSPACE_PUBLISH;
    const signature = await signer.signMessage(computeGossipSigningPayload(type, contextGraphId, timestamp, payload));
    return encodeGossipEnvelope({ version: GOSSIP_ENVELOPE_VERSION, type, contextGraphId, agentAddress: signer.address,
      timestamp, signature: ethers.getBytes(signature), payload });
  };
  const time = Date.now();
  const wire = await signedAt(time);
  receipts.mockImplementation(actual.verifiedPromotionEvidence as never);
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(tmpdir(), 'peer-receipt-'));
  const receive = async (replayFirst: boolean) => {
    const path = join(home, String(replayFirst) + '.nq');
    let store = new OxigraphStore(path);
    let engine = new DKGQueryEngine(store);
    const loadFeed = () => readPeerPromotions({
      store, peerId: '12D3own', keepsContextGraphLocally: () => true, contextGraphExists: async () => true,
      resolveContextGraphReadAuthority: async () => ({
        outcome: 'allowed', source: 'rfc64-public', reason: 'accepted-public-policy', grantScope: 'public', metadataBootstrap: 'eligible',
      }),
      resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
      assertSharedMemoryQueryReadinessV1: () => {},
      query: (sparql, opts) => engine.query(sparql, opts as never),
    }, null, contextGraphId);
    const handler = new actual.SharedMemoryHandler(store, new TypedEventBus(), {
      sharedMemoryOwnedEntities: new Map(), localAgentAddresses: () => [recipient.address],
      workspaceRecipientPrivateKeys: () => [key],
      contextGraphMetaOracle: async () => ({ accessPolicy: 'private', allowedAgents: [signer.address, recipient.address],
        participantAgents: [], revokedAgents: [] }),
    });
    if (replayFirst) {
      await handler.handle(wire, 'host-relay-peer', undefined, { trustedReplay: true });
      expect((await loadFeed())[0]).toMatchObject({ unverified: true, agentUri: '' });
    }
    await handler.handle(wire, publisherPeerId);
    expect(await loadFeed()).toMatchObject([{ agentUri: toAgentDid(signer.address), shareOperationId }]);
    await handler.handle(await signedAt(time + 1000), publisherPeerId);
    expect(await loadFeed()).toMatchObject([{ agentUri: toAgentDid(signer.address), shareOperationId }]);
    const subject = (await loadFeed())[0]!.eventUri;
    const graph = 'did:dkg:context-graph:' + contextGraphId + '/_shared_memory_meta';
    for (const [predicate, object] of [
      ['http://www.w3.org/ns/prov#wasAttributedTo', toAgentDid(recipient.address)],
      ['http://dkg.io/ontology/publicQuadsDigest', '"changed"'],
      ['http://dkg.io/ontology/publishedAt', '"2020-01-02T00:00:00.000Z"'],
    ] as const) {
      const original = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { <${subject}> <${predicate}> ?o } }`);
      if (original.type !== 'bindings' || original.bindings.length !== 1) throw new Error('Expected one original value');
      const row = { graph, subject, predicate, object: original.bindings[0]!.o! };
      const changed = { ...row, object };
      await store.delete([row]);
      await store.insert([changed]);
      expect(await loadFeed()).toMatchObject([{ eventUri: subject, agentUri: '', unverified: true }]);
      await store.delete([changed]);
      await store.insert([row]);
      expect(await loadFeed()).toMatchObject([{ agentUri: toAgentDid(signer.address), shareOperationId }]);
    }
    if (replayFirst) {
      // Use the publisher's real bounded cache without sending 4096
      // unrelated encrypted messages through the handler.
      const { rememberVerifiedPromotion } = await import('../../publisher/dist/verified-promotion.js');
      const [receipt] = actual.verifiedPromotionEvidence(store, contextGraphId);
      expect(receipt?.shareOperationId).toBe(shareOperationId);
      for (let i = 0; i < 4096; i++) {
        rememberVerifiedPromotion(store, { ...receipt!, shareOperationId: 'other-' + i });
      }
    } else {
      await store.close();
      store = new OxigraphStore(path);
      engine = new DKGQueryEngine(store);
    }
    expect(actual.verifiedPromotionEvidence(store, contextGraphId).some(item => item.shareOperationId === shareOperationId)).toBe(false);
    const [downgraded] = await loadFeed();
    expect(downgraded).toMatchObject({ eventUri: subject, agentUri: '', unverified: true });
    expect(downgraded!.shareOperationId).toBeUndefined();
    await store.close();
  };
  try {
    await receive(false);
    await receive(true);
  } finally {
    receipts.mockReset();
    await rm(home, { recursive: true, force: true });
  }
});

it('rejects unusable local identities and arbitrary SPARQL', () => {
  for (const peer of ['bad"', 'unknown', '']) expect(() => peerPromotionQuery(peer, 'scope')).toThrow();
});

it.each(['trust query', 'metadata confirmation'])('withholds a private page if access is revoked during the last %s', async boundary => {
  const store = new OxigraphStore();
  const caller = '0x' + '12'.repeat(20);
  let allowed = true;
  const reader = {
    store, peerId: '12D3own', keepsContextGraphLocally: () => true, contextGraphExists: async () => true,
    resolveContextGraphReadAuthority: async () => allowed
      ? { outcome: 'allowed', grantScope: 'caller', source: 'registered' }
      : { outcome: 'denied', source: 'registered', reason: 'private' },
    resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
    assertSharedMemoryQueryReadinessV1: () => {},
    query: async () => ({ bindings: [{ op: 'urn:private', subject: 'urn:ka', agent: toAgentDid(caller),
      ts: '2026-01-01T00:00:00Z', g: 'did:dkg:context-graph:private/_shared_memory_meta' }] }),
  };
  const load = () => readPeerPromotions(reader as never, null, 'private', caller);
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    expect(await load()).toMatchObject([{ eventUri: 'urn:private' }]);
    const query = store.query.bind(store);
    let checked = false;
    vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
      expect(args[0]).toContain('chainEvidenceMode');
      checked = true;
      if (boundary === 'trust query') {
        paused.resolve();
        await release.promise;
      }
      return query(...args);
    });
    vi.spyOn(reader, 'resolveSharedMemoryReadAdmission').mockImplementation(async () => {
      if (boundary === 'metadata confirmation' && checked) {
        paused.resolve();
        await release.promise;
      }
      return { outcome: 'allowed' };
    });
    const page = load();
    await Promise.race([paused.promise, page.then(() => { throw new Error('trust query skipped'); })]);
    allowed = false;
    release.resolve();
    expect(await page).toEqual([]);
  } finally {
    release.resolve();
    vi.restoreAllMocks();
    await store.close();
  }
});

it('requires finalized scoped admission before reading any catalog and honors a later query denial', async () => {
  const caller = '0x' + '12'.repeat(20);
  const catalog = vi.spyOn(live, 'readRemoteCatalogSealsV1').mockResolvedValue({ rows: [], unknownScope: false });
  const query = vi.fn(async () => { throw new QueryAccessDeniedError(); });
  let denyFinalized = true;
  const authority = vi.fn(async (_id, opts) =>
    denyFinalized && opts.authorityReadMode === 'finalized-index'
      ? { outcome: 'denied', source: 'registered', reason: 'private' }
      : { outcome: 'allowed', grantScope: 'caller', source: 'registered' });
  const reader = {
    peerId: '12D3own', resolveContextGraphReadAuthority: authority, query,
    resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
    assertSharedMemoryQueryReadinessV1: () => {},
  };
  const observe = () => readPeerPromotions(reader as never, {} as never, 'private', caller);
  try {
    expect(await observe()).toEqual([]);
    expect(query).not.toHaveBeenCalled();
    denyFinalized = false;
    expect(await observe()).toEqual([]);
    expect(query).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ accessDenied: 'error', callerAgentAddress: caller }));
    expect(catalog).not.toHaveBeenCalled();
  } finally { vi.restoreAllMocks(); }
});

it('keeps the newest 40 distinct operations at their share times without duplicating catalog replay', async () => {
  const store = new OxigraphStore();
  const engine = new DKGQueryEngine(store);
  const contextGraphId = 'demo/graph';
  const root = 'did:dkg:context-graph:' + contextGraphId;
  const graph = root + '/_shared_memory_meta';
  const type = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
  const dkg = 'http://dkg.io/ontology/';
  const time = (n: number) => new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString();
  const authorAddress = '0x' + '11'.repeat(20);
  const op = (n: number, peer: string | null = '12D3remote', g = graph) => {
    const q = (predicate: string, object: string) => ({ subject: 'urn:op:' + n, graph: g, predicate, object });
    return [
      q(type, dkg + 'WorkspaceOperation'),
      q(dkg + 'shareOperationId', JSON.stringify('share-' + n)),
      q(dkg + 'publicQuadsDigest', '"verified"'),
      q('http://www.w3.org/ns/prov#wasAttributedTo', toAgentDid('0x' + '55'.repeat(20))),
      ...(peer === null ? [] : [q(dkg + 'publisherPeerId', JSON.stringify(peer))]),
      q(dkg + 'publishedAt', JSON.stringify(time(n)) + '^^<http://www.w3.org/2001/XMLSchema#dateTime>'),
      ...(n === 39 ? [
        q(dkg + 'rootEntity', 'urn:z'), q(dkg + 'rootEntity', 'urn:a'),
        q(dkg + 'publishedAt', JSON.stringify(time(47))), q(dkg + 'publishedAt', '"invalid"'),
        q(dkg + 'subGraphName', '"notes"'),
      ] : [q(dkg + 'kaUal', 'urn:ka:' + (n === 41 ? 40 : n)),
        q(dkg + 'assertionVersion', '"1"^^<http://www.w3.org/2001/XMLSchema#integer>')]),
    ];
  };
  try {
    await store.insert([
      { graph: root + '/_meta', subject: 'urn:notes', predicate: type, object: dkg + 'SubGraph' },
      { graph: root + '/_meta', subject: 'urn:notes', predicate: 'http://schema.org/name', object: '"notes"' },
      ...Array.from({ length: 42 }, (_, n) => op(n, '12D3remote', n === 39 ? root + '/notes/_shared_memory_meta' : graph)).flat(),
      { graph, subject: 'urn:op:42', predicate: dkg + 'publisherPeerId', object: '"12D3other"' },
      ...op(42, '12D3own'), ...op(43, ''), ...op(44, 'unknown'), ...op(45, null),
      ...op(46, '12D3remote', root + '/unregistered/_shared_memory_meta'),
      ...op(48, '12D3remote', root + '/_meta'),
    ]);
    const catalog = vi.spyOn(live, 'readRemoteCatalogSealsV1').mockImplementation(async (_p, _s, _id, _signal, eligible) => ({ unknownScope: false, ...await eligible!([{
      row: { sealDigest: 'too-old' }, scope: { authorAddress },
      payload: { kaUal: 'urn:ka:0', assertionMerkleRoot: '0x' + 'ab'.repeat(32), assertionVersion: '1', assertionFinalizedAt: time(50) },
    }, {
      row: { sealDigest: 'replayed' }, scope: { authorAddress },
      payload: { kaUal: 'urn:ka:40', assertionMerkleRoot: '0x' + 'ab'.repeat(32), assertionVersion: '1', assertionFinalizedAt: time(49) },
    }] as never) }));
    const reader: Parameters<typeof readPeerPromotions>[0] = {
      store, peerId: '12D3own', keepsContextGraphLocally: () => true, contextGraphExists: async () => true,
      resolveContextGraphReadAuthority: async () => ({
        outcome: 'allowed', source: 'rfc64-public', reason: 'accepted-public-policy', grantScope: 'public', metadataBootstrap: 'eligible',
      }),
      resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
      assertSharedMemoryQueryReadinessV1: () => {},
      query: (sparql, opts) => engine.query(sparql, opts as never),
    };
    const loadFeed = () => readPeerPromotions(reader, {} as never, contextGraphId);
    const signedRow = (n: number) => ({
      contextGraphId, operation: 'urn:op:' + n, publicQuadsDigest: 'verified', shareOperationId: 'share-' + n, author: '0x' + '55'.repeat(20),
      time: Date.parse(time(n)), publisherPeerId: '12D3remote', ual: 'urn:ka:' + Math.min(n, 40), version: '1', assertionMerkleRoot: '0x' + 'ab'.repeat(32),
    });
    const signed = [0, 40, 41].map(signedRow);
    receipts.mockReturnValue(signed);
    const events = await loadFeed();
    expect(catalog).toHaveBeenCalledOnce();
    // Ensure lookup errors cannot masquerade as successful deduplication
    // via the feed's partial-success fallback.
    await expect(catalog.mock.results[0]!.value).resolves.toMatchObject({ rows: [] });
    expect(events[0]).toMatchObject({ agentUri: toAgentDid(signed[0]!.author), shareOperationId: 'share-41' });
    // A stale receipt must not hide another surviving operation for the same content.
    receipts.mockReturnValueOnce([...signed, { ...signed[0], operation: 'urn:op:retired', shareOperationId: 'retired' }]);
    expect((await loadFeed())[0]?.eventUri).toBe('urn:op:41');
    const changed = [40, 41].map(n => ({ graph, subject: 'urn:op:' + n, predicate: dkg + 'publicQuadsDigest', object: '"changed"' }));
    await store.insert(changed);
    const conflicting = await loadFeed();
    expect(conflicting[0]).toMatchObject({ eventUri: 'urn:dkg:catalog-promotion:replayed', agentUri: toAgentDid(authorAddress) });
    expect(conflicting[1]).toMatchObject({ eventUri: 'urn:op:41', unverified: true, agentUri: '' });
    await store.delete(changed);
    // The same author can commit different content at an identical
    // coordinate. Neither an on-page nor an older share hides that seal.
    receipts.mockReturnValueOnce(signed.map(item => ({ ...item, assertionMerkleRoot: '0x' + 'cd'.repeat(32) })));
    const different = await loadFeed();
    expect(different.slice(0, 3).map(item => item.eventUri)).toEqual([
      'urn:dkg:catalog-promotion:too-old', 'urn:dkg:catalog-promotion:replayed', 'urn:op:41',
    ]);
    // A cached receipt for the same asset but a retired operation cannot
    // confer trust on the still-present, otherwise identical pulled row.
    receipts.mockReturnValueOnce([{ ...signed[0], operation: 'urn:op:retired' }, ...signed.slice(1)]);
    expect((await loadFeed())[0]!.eventUri).toBe('urn:dkg:catalog-promotion:too-old');
    receipts.mockReturnValueOnce([]);
    const pulled = await loadFeed();
    expect(pulled.slice(0, 2).map(event => event.eventUri)).toEqual([
      'urn:dkg:catalog-promotion:too-old', 'urn:dkg:catalog-promotion:replayed',
    ]);
    expect(pulled[1]!.agentUri).toBe(toAgentDid(authorAddress));
    for (const [index, n] of [[2, 41], [3, 40]] as const) {
      expect(pulled[index]).toMatchObject({ eventUri: 'urn:op:' + n, subjectUri: 'urn:ka:40', agentUri: '', unverified: true });
      expect(new Date(pulled[index]!.publishedAt).toISOString()).toBe(time(n));
      expect(pulled[index]!.shareOperationId).toBeUndefined();
    }
    receipts.mockReturnValueOnce([]);
    catalog.mockImplementationOnce(async (_p, _s, _id, _signal, eligible) => ({ unknownScope: false, ...await eligible!([{
      row: { sealDigest: 'below-window' }, scope: { authorAddress },
      payload: { kaUal: 'urn:ka:40', assertionMerkleRoot: '0x' + 'ab'.repeat(32), assertionVersion: '1', assertionFinalizedAt: '2020-01-01T00:00:00.000Z' },
    }] as never) }));
    const filled = await loadFeed();
    expect(filled).toHaveLength(40);
    expect(filled.slice(-2).map(row => row.eventUri)).toEqual(['urn:op:3', 'urn:op:2']);
    catalog.mockImplementationOnce(async (_p, _s, _id, _signal, eligible) => ({ unknownScope: false, ...await eligible!([{
      row: { sealDigest: 'successor' }, scope: { authorAddress },
      payload: { kaUal: 'urn:ka:40', assertionVersion: '2', assertionFinalizedAt: time(49) },
    }] as never) }));
    const updated = await loadFeed();
    expect(updated[0]).toMatchObject({ subjectUri: 'urn:ka:40', eventUri: 'urn:dkg:catalog-promotion:successor' });
    expect(updated.slice(1, 3)).toEqual(events.slice(0, 2));
    // All 48 seals refer to genuine shares outside the endpoint's 41-row
    // window. None should resurface at the more recent finalization time.
    const older = Array.from({ length: 48 }, (_, i) => -1 - i);
    await store.insert(older.flatMap(n => op(n)));
    receipts.mockReturnValueOnce(older.map(signedRow));
    catalog.mockImplementationOnce(async (_p, _s, _id, _signal, eligible) => ({
      unknownScope: false, ...await eligible!(older.map(n => ({
        row: { sealDigest: 'older-' + n }, scope: { authorAddress },
        payload: { kaUal: 'urn:ka:' + n, assertionMerkleRoot: '0x' + 'ab'.repeat(32), assertionVersion: '1', assertionFinalizedAt: time(55) },
      })) as never),
    }));
    const reconciled = await readPeerPromotionPage(reader, {} as never, contextGraphId, undefined, undefined,
      { window: 41, allowUnknownScope: false, completeness: 'complete' });
    expect(reconciled.events).toHaveLength(41);
    expect(reconciled.events.every(row => row.eventUri.startsWith('urn:op:'))).toBe(true);
    await expect(catalog.mock.results.at(-1)!.value).resolves.toMatchObject({ rows: [] });
    // A peer can reuse an operation URI in a distinct registered metadata graph.
    const plan = root + '/plan/_shared_memory_meta';
    await store.insert([
      { graph: root + '/_meta', subject: 'urn:plan', predicate: type, object: dkg + 'SubGraph' },
      { graph: root + '/_meta', subject: 'urn:plan', predicate: 'http://schema.org/name', object: '"plan"' },
      ...op(39, '12D3remote', plan).map(row => ({
        ...row, predicate: row.predicate.replace('rootEntity', 'entity'),
        object: row.predicate.endsWith('rootEntity') ? row.object + ':plan'
          : row.predicate.endsWith('wasAttributedTo') ? 'urn:author:plan'
          : row.predicate.endsWith('publishedAt') ? JSON.stringify(time(44))
          : row.object,
      })),
      { graph: root + '/notes/_shared_memory_meta', subject: 'urn:op:39', predicate: dkg + 'entity', object: 'urn:0' },
    ]);
    const shared = (await loadFeed()).filter(row => row.eventUri === 'urn:op:39');
    expect(shared).toMatchObject([
      { subGraph: 'plan', agentUri: '', unverified: true, subjectUri: 'urn:a:plan' },
      { subGraph: 'notes', agentUri: '', unverified: true, subjectUri: 'urn:0' },
    ]);
    expect(shared.map(row => new Date(row.publishedAt).toISOString())).toEqual([time(44), time(39)]);
    catalog.mockResolvedValueOnce({ rows: [], unknownScope: false, denied: true });
    await expect(loadFeed()).resolves.toEqual([]);
    const trust = Object.assign(new Error('trust changed during older-share lookup'), { code: 'CORE_CACHE_QUERY_TRUST_REQUIRED' });
    catalog.mockRejectedValueOnce(trust);
    await expect(loadFeed()).rejects.toBe(trust);
    catalog.mockResolvedValueOnce({ rows: [], unknownScope: false });
    const tied = Array.from({ length: 44 }, (_, i) => 'urn:tie:' + (i % 2 ? 'A' : 'a') + i);
    await store.insert(tied.flatMap(subject => op(5).map(row => ({ ...row, subject,
      object: row.predicate.endsWith('publishedAt') ? JSON.stringify(time(59)) : row.object,
    }))));
    const page = await loadFeed();
    expect(page.map(row => row.eventUri)).toEqual(tied.sort().slice(0, 40));
    catalog.mockImplementationOnce(async () => {
      await markCoreTrustedGraph(store, contextGraphId);
      return { rows: [], unknownScope: false };
    });
    await expect(loadFeed()).rejects.toMatchObject({ code: 'CORE_CACHE_QUERY_TRUST_REQUIRED' });
    catalog.mockRestore();
    // A lookup for one old version stays bounded across shares and authors.
    await store.insert(Array.from({ length: 48 }, (_, n) => op(100 + n).map(row => ({
      ...row, object: row.predicate === dkg + 'kaUal' ? 'urn:ka:0'
        : row.predicate === dkg + 'assertionVersion' ? JSON.stringify(String(1 + n % 12))
          : row.predicate.endsWith('wasAttributedTo') ? 'urn:author:' + n : row.object,
    }))).flat());
    const matches = await store.query(peerPromotionQuery('12D3own', contextGraphId, ['urn:op:0']));
    expect(matches).toMatchObject({ type: 'bindings', bindings: [{ op: 'urn:op:0', ual: '"urn:ka:0"', version: '"1"' }] });
    // Two distinct workspace operations remain, neither redated by replay.
    expect(events.slice(0, 2).map(e => new Date(e.publishedAt).toISOString())).toEqual([time(41), time(40)]);
    expect(events.map(e => [e.eventUri, e.subjectUri])).toEqual(Array.from({ length: 40 }, (_, i) => {
      const n = 41 - i;
      return ['urn:op:' + n, n === 39 ? 'urn:a' : 'urn:ka:' + (n === 41 ? 40 : n)];
    }));
    expect(new Date(events[2].publishedAt).toISOString()).toBe(time(39));
    expect(events[2].subGraph).toBe('notes');
  } finally { receipts.mockReset(); vi.restoreAllMocks(); await store.close(); }
});

it('keeps healthy and legacy rows and only filters matching local inventory seals', async () => {
  const store = new OxigraphStore();
  const fixtures = ['11', '22', '33'].map(octet => {
    const authorAddress = '0x' + octet.repeat(20);
    return { scope: { contextGraphId: 'scope', authorAddress, subGraphName: null, networkId: 'hardhat1',
      governanceChainId: null, governanceContractAddress: null, ownershipTransitionDigest: null, era: '0', bucketCount: '1' },
      snapshot: { authorAddress }, verifiedHead: {} };
  });
  const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
  const reader = {
    peerId: '12D3own', store,
    resolveContextGraphReadAuthority: async () => ({
      outcome: 'allowed', source: 'rfc64-public', reason: 'accepted-public-policy', grantScope: 'public', metadataBootstrap: 'eligible',
    } as const),
    resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' } as const),
    assertSharedMemoryQueryReadinessV1: () => {},
    query: async () => ({ bindings: [{ op: 'urn:legacy', subject: 'urn:legacy', agent: 'urn:peer', ts: time(50) }] }),
  };
  const persistence = {
    controlObjects: {}, inventory: { isStagedCatalogHeadV1: () => false },
    swmAuthorInventory: { readSwmAuthorInventoryRowV1: () => ({ sealDigest: '44' }) },
  };
  const observe = (signal?: AbortSignal) => readPeerPromotions(reader, persistence as never, 'scope', undefined, signal);
  try {
    vi.spyOn(heads, 'loadAppliedHeadSnapshot').mockResolvedValue({ heads: fixtures, failedGraphs: [] } as never);
    vi.spyOn(catalogs, 'loadExactAppliedCatalogRowsV1').mockImplementation(async (_store, _head, scope) => {
      const index = fixtures.findIndex(f => f.scope.authorAddress === scope.authorAddress);
      if (index === 0) throw new Error('bad bucket');
      return Array.from({ length: index === 1 ? 21 : 24 }, (_, i) => ({
        sealDigest: String(i + (index === 1 ? 0 : 21)), assertionCoordinate: 'asset-' + index + '-' + i,
      })) as never;
    });
    const seal = vi.spyOn(seals, 'readCatalogSeals').mockImplementation(async (_store, requests) =>
      requests.filter(({ row }) => Number(row.sealDigest) !== 42).map(({ scope, row }) => ({
        row, scope, payload: { assertionVersion: '1', kaUal: 'urn:ka:' + row.sealDigest, assertionFinalizedAt: time(Number(row.sealDigest)) },
      })) as never);
    const events = await observe();
    expect(events.map(event => event.subjectUri)).toEqual([
      'urn:legacy', 'urn:ka:43', ...Array.from({ length: 38 }, (_, n) => 'urn:ka:' + (41 - n)),
    ]);
    expect(events[1].timeSource).toBe('finalized');
    expect(seal.mock.calls[0][1]).toHaveLength(45);
    expect(new Set(seal.mock.calls[0][1].map(entry => entry.scope.authorAddress)).size).toBe(2);
    const load = vi.mocked(catalogs.loadExactAppliedCatalogRowsV1);
    expect(load).toHaveBeenCalledTimes(3);
    await observe();
    expect(load).toHaveBeenCalledTimes(4); // retry failed author only
    fixtures[1].verifiedHead = { replaced: true };
    await observe();
    expect(load).toHaveBeenCalledTimes(6); // failed author and successor only
    const controller = new AbortController();
    seal.mockClear().mockImplementationOnce(async (_store, _requests, signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort(new Error('disconnected'));
      return [];
    });
    await expect(observe(controller.signal)).rejects.toThrow('disconnected');
    expect(seal).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); await store.close(); }
});

it('isolates graph heads and retries inventory and bucket failures without a new head', async () => {
  const authorAddress = '0x' + '11'.repeat(20);
  const fixtures = ['allowed', 'other'].map(contextGraphId => ({
    scope: { contextGraphId, authorAddress, subGraphName: null, networkId: 'hardhat1',
      governanceChainId: null, governanceContractAddress: null, ownershipTransitionDigest: null, era: '0', bucketCount: '1' },
    snapshot: { authorAddress }, verifiedHead: {},
  }));
  const reader = {
    peerId: '12D3own', store: { query: async () => ({ type: 'bindings', bindings: [] }) }, query: async () => ({ bindings: [] }),
    resolveContextGraphReadAuthority: async (id: string) => ({
      outcome: id === 'allowed' ? 'allowed' : 'denied', grantScope: 'caller', source: 'registered',
    }),
    resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
    assertSharedMemoryQueryReadinessV1: () => {},
  };
  const persistence = {
    controlObjects: {}, inventory: { isStagedCatalogHeadV1: () => false },
    swmAuthorInventory: { readSwmAuthorInventoryRowV1: () => undefined },
  };
  const observe = async (id = 'allowed') => (await readPeerPromotions(reader as never, persistence as never, id, authorAddress))
    .map(event => event.eventUri);
  try {
    const inventory = vi.spyOn(heads, 'loadAppliedHeadSnapshot').mockResolvedValue({ heads: fixtures, failedGraphs: [] } as never);
    const load = vi.spyOn(catalogs, 'loadExactAppliedCatalogRowsV1').mockImplementation(async (_store, _head, scope) =>
      [{ sealDigest: scope.contextGraphId }] as never);
    vi.spyOn(seals, 'readCatalogSeals').mockImplementation(async (_store, requests) =>
      requests.map(({ scope, row }) => ({ row, scope, payload: {
        kaUal: 'urn:ka:' + row.sealDigest, assertionFinalizedAt: '2026-02-01T00:00:00Z', assertionVersion: '1',
      } })) as never);
    const partial = vi.mocked(seals.readCatalogSeals);
    partial.mockImplementationOnce(async (_store, requests, _signal, onFailure) => {
      onFailure!(new Error('remote window unavailable'));
      return [{ ...requests[0], payload: { assertionVersion: '1', kaUal: 'urn:local', assertionFinalizedAt: '2026-02-01T00:00:00Z' } }] as never;
    });
    vi.spyOn(persistence.swmAuthorInventory, 'readSwmAuthorInventoryRowV1')
      .mockReturnValueOnce({ sealDigest: 'allowed' } as never);
    await expect(observe()).rejects.toThrow('remote window unavailable');
    vi.mocked(persistence.swmAuthorInventory.readSwmAuthorInventoryRowV1)
      .mockImplementationOnce(() => { throw new Error('local inventory offline'); });
    await expect(observe()).rejects.toThrow('local inventory offline');
    const expected = ['urn:dkg:catalog-promotion:allowed'];
    expect(await observe()).toEqual(expected);
    const page = () => readPeerPromotionPage(reader as never, persistence as never,
      'allowed', authorAddress, undefined, { window: 41, completeness: 'complete', allowUnknownScope: true });
    inventory.mockResolvedValueOnce({ heads: [fixtures[0]], failedGraphs: [undefined] } as never);
    const partialPage = await page();
    expect(partialPage.events.map(event => event.eventUri)).toEqual(expected);
    expect(partialPage.retryable).toBe(true);
    inventory.mockResolvedValueOnce({ heads: [], failedGraphs: [undefined] } as never);
    await expect(page()).rejects.toMatchObject({ code: 'CATALOG_HEAD_UNAVAILABLE' });
    inventory.mockResolvedValueOnce({ heads: fixtures, failedGraphs: ['allowed'] } as never);
    await expect(page()).rejects.toMatchObject({ code: 'CATALOG_HEAD_UNAVAILABLE' });
    const completePage = await page();
    expect(completePage.events.map(event => event.eventUri)).toEqual(expected);
    expect(completePage.retryable).toBe(undefined);
    receipts.mockReturnValueOnce([{ contextGraphId: 'allowed', operation: 'urn:old',
      publisherPeerId: '12D3remote', ual: 'urn:ka:allowed', version: '1' }]);
    const reads = vi.spyOn(reader, 'query')
      .mockResolvedValueOnce({ bindings: Array.from({ length: 41 }, (_, index) => ({
        op: 'urn:op:' + index, subject: 'urn:asset:' + index, agent: 'urn:author', ts: '2026-02-01T00:00:00Z',
      })) } as never)
      .mockRejectedValueOnce(new QueryAccessDeniedError());
    await expect(page()).resolves.toEqual({ events: [] });
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockRestore();
    expect(await observe('other')).toEqual([]);
    inventory.mockRejectedValueOnce(new Error('inventory failed'));
    await expect(observe()).rejects.toThrow('inventory failed');
    expect(await observe()).toEqual(expected);
    fixtures[0].verifiedHead = {};
    load.mockRejectedValueOnce(new Error('bucket failed'));
    await expect(observe()).rejects.toThrow('bucket failed');
    expect(await observe()).toEqual(expected);
    expect(load.mock.calls.every(call => call[2].contextGraphId === 'allowed')).toBe(true);
  } finally { vi.restoreAllMocks(); }
});

it('revalidates just the newest live window across large unchanged author catalogs', async () => {
  const successor = {};
  const authors = ['11', '22', '33'].map((octet, index) => {
    const authorAddress = '0x' + octet.repeat(20);
    return { scope: { contextGraphId: 'scope', authorAddress, subGraphName: null, networkId: 'hardhat1',
      governanceChainId: null, governanceContractAddress: null, ownershipTransitionDigest: null, era: '0', bucketCount: '1' },
      snapshot: { authorAddress }, verifiedHead: {}, index };
  });
  const persistence = {
    controlObjects: {}, inventory: { isStagedCatalogHeadV1: () => false },
    swmAuthorInventory: { readSwmAuthorInventoryRowV1: () => undefined },
  };
  try {
    vi.spyOn(heads, 'loadAppliedHeadSnapshot').mockResolvedValue({ heads: authors, failedGraphs: [] } as never);
    const load = vi.spyOn(catalogs, 'loadExactAppliedCatalogRowsV1').mockImplementation(async (_store, _head, scope) => {
      const author = authors.findIndex(f => f.scope.authorAddress === scope.authorAddress);
      return Array.from({ length: authors[author].verifiedHead === successor ? 513 : 512 }, (_, i) => ({ sealDigest: String(3 * i + author) })) as never;
    });
    const retired = new Set<string>();
    const read = vi.spyOn(seals, 'readCatalogSeals').mockImplementation(async (_store, requests) =>
      requests.filter(({ row }) => !retired.has(row.sealDigest)).map(({ scope, row }) => ({
        row, scope, payload: { assertionVersion: '1', kaUal: 'urn:ka:' + row.sealDigest, assertionFinalizedAt: new Date(Number(row.sealDigest)).toISOString() },
      })) as never);
    const observe = () => live.readRemoteCatalogSealsV1(persistence as never, {} as never, 'scope').then(page => page.rows);
    const staged = vi.spyOn(persistence.inventory, 'isStagedCatalogHeadV1').mockReturnValue(true);
    expect(await observe()).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    staged.mockReturnValue(false);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const check = read.getMockImplementation()!;
    read.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return check(...args);
    });
    const suspended = observe();
    await entered.promise;
    const warm = await observe();
    release.resolve();
    const newest = Array.from({ length: 40 }, (_, i) => String(1535 - i));
    for (const result of [warm, await suspended]) expect(result.map(x => x.row.sealDigest)).toEqual(newest);
    expect(load).toHaveBeenCalledTimes(3);
    authors[0].verifiedHead = successor;
    read.mockClear();
    expect((await observe())[0].row.sealDigest).toBe('1536');
    expect(read.mock.calls[0][1]).toHaveLength(48);
    retired.add('1536');
    retired.add('1535');
    read.mockClear();
    const window = await observe();
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][1]).toHaveLength(48);
    expect(window.slice(0, 40).map(entry => entry.row.sealDigest)).toEqual(
      Array.from({ length: 40 }, (_, i) => String(1534 - i)));
    const bindings = window.map(({ scope, payload }, i) => ({
      op: 'urn:op:' + i, ts: new Date(i === 39 ? 1 : 2000 + i).toISOString(),
      agent: toAgentDid(scope.authorAddress), subject: payload.kaUal, ual: payload.kaUal,
      version: '1', kaCount: '1', versionCount: '1', publisher: '12D3remote', digestCount: '1', commitment: 'digest-' + i,
      shareOperationId: 'share-' + i, shareCount: '1',
    }));
    receipts.mockReturnValue(bindings.map((row, i) => ({
      contextGraphId: 'scope', operation: row.op, publicQuadsDigest: row.commitment, publisherPeerId: row.publisher, author: window[i]!.scope.authorAddress,
      shareOperationId: row.shareOperationId, time: Date.parse(row.ts), ual: row.ual, version: row.version,
    })));
    const reader = {
      peerId: '12D3self', store: { query: async () => ({ type: 'bindings', bindings: [] }) }, query: async () => ({ bindings }),
      resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', source: 'registered', grantScope: 'public' }),
      resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
      assertSharedMemoryQueryReadinessV1: () => {},
    };
    const feed = (signal?: AbortSignal) => readPeerPromotions(reader as never, persistence as never, 'scope', undefined, signal);
    expect((await readPeerPromotionPage(reader as never, persistence as never, 'scope',
      undefined, undefined, { window: 41, completeness: 'complete', allowUnknownScope: true })).events).toHaveLength(41);
    const replay = await feed();
    expect(replay).toHaveLength(40);
    expect(replay.slice(0, 39).map(event => event.publishedAt)).toEqual(bindings.slice(0, 39).reverse().map(row => row.ts));
    expect(replay[39]).toMatchObject({ subjectUri: 'urn:ka:1494', timeSource: 'finalized' });
    read.mockRejectedValueOnce(new Error('first window offline'));
    const partial = await feed();
    expect(partial[0].eventUri).toBe('urn:op:38');
    expect(partial[39].subjectUri).toBe('urn:ka:1488');
    const controller = new AbortController();
    read.mockImplementationOnce(async () => { controller.abort(new Error('cancelled')); throw controller.signal.reason; });
    await expect(feed(controller.signal)).rejects.toThrow('cancelled');
    read.mockRejectedValueOnce(new Error('catalog offline'));
    await expect(readPeerPromotions(reader as never, persistence as never, 'scope', undefined, undefined, 'complete'))
      .rejects.toMatchObject({ code: 'CATALOG_HEAD_UNAVAILABLE' });
    expect(await feed()).toEqual(replay);
    read.mockRejectedValue(new Error('catalog offline'));
    expect((await feed()).map(row => row.eventUri)).toEqual(replay.slice(0, 39).map(row => row.eventUri).concat('urn:op:39'));
  } finally { receipts.mockReset(); vi.restoreAllMocks(); }
});

it('batches bounded subject reads across authors, isolates a store failure and drains on abort', async () => {
  const requests = Array.from({ length: 240 }, (_, i) => ({
    scope: { contextGraphId: 'scope', subGraphName: null, authorAddress: '0x' + (i % 2 ? '11' : '22').repeat(20) },
    row: { assertionCoordinate: 'asset-' + i, sealDigest: String(i) },
  })) as never;
  let active = 0;
  let max = 0;
  const query = vi.fn(async () => {
    max = Math.max(max, ++active);
    await Promise.resolve();
    active--;
    return { type: 'bindings', bindings: [] };
  });
  await expect(seals.readCatalogSeals({ query } as never, requests)).resolves.toEqual([]);
  expect(max).toBe(4);
  expect(query).toHaveBeenCalledTimes(10);
  query.mockClear().mockRejectedValueOnce(new Error('transient'));
  await expect(seals.readCatalogSeals({ query } as never, requests)).rejects.toThrow('transient');
  expect(query).toHaveBeenCalledTimes(10);
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const cleanup = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  const drained: number[] = [];
  const pending = vi.fn((_sparql, opts) => new Promise((_resolve, reject) => {
    const slot = signals.length;
    signals.push(opts.signal);
    opts.signal?.addEventListener('abort', () => {
      void cleanup[slot]!.promise.then(() => {
        drained.push(slot);
        reject(opts.signal.reason);
      });
    }, { once: true });
    if (signals.length === 4) entered.resolve();
  }));
  const reading = seals.readCatalogSeals({ query: pending } as never, requests, controller.signal);
  await entered.promise;
  expect(signals.every(signal => signal === controller.signal)).toBe(true);
  const reason = new Error('disconnected');
  const settled = vi.fn();
  const done = reading.finally(settled);
  const rejected = expect(done).rejects.toBe(reason);
  controller.abort(reason);
  for (const index of [2, 0, 3]) cleanup[index]!.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(drained).toEqual([2, 0, 3]);
  expect(settled).not.toHaveBeenCalled();
  cleanup[1]!.resolve();
  await rejected;
  expect(drained).toEqual([2, 0, 3, 1]);
  expect(pending).toHaveBeenCalledTimes(4);
});

it('invalidates the applied scope after post-commit diagnostics fail and preserves the error', async () => {
  const emit = vi.fn();
  const failure = new Error('post-commit diagnostic read failed');
  const run = (applied: () => boolean) => withCatalogRefresh({ eventBus: { emit } } as never,
    { contextGraphId: 'cg' } as never, async () => { throw failure; }, applied);
  await expect(run(() => false)).rejects.toBe(failure);
  await expect(run(() => { throw new Error('inventory offline'); })).rejects.toBe(failure);
  expect(emit).not.toHaveBeenCalled();
  await expect(run(() => true)).rejects.toBe(failure);
  expect(emit).toHaveBeenCalledTimes(1);
  expect(emit.mock.calls[0][1]).toMatchObject({ contextGraphId: 'cg', layers: ['swm'] });
});
