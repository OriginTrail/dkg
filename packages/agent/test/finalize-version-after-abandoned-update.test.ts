/**
 * GH#2958 — a finalized-but-never-published update must not burn the version number of the
 * next draft. `update()` (and the publisher, StorageACK handler, peers and the chain behind it)
 * require `confirmed + 1`; finalize used to number a draft of a published KA as
 * `lifecycle row + 1`, where the lifecycle row is "last FINALIZED", so every abandoned finalize
 * pushed all later drafts one number too high and the KA could never be updated again.
 *
 * Hermetic: a real DKGPublisher + the real agent facade over an in-memory store, a chain stub,
 * and a hand-seeded "A is published and confirmed" state (the same rows a real confirmed publish
 * leaves). The end-to-end proof on a real chain is in e2e-memory-layers.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AUTHOR_SCHEME_VERSION_V1,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  TypedEventBus,
  assertionLifecycleUri,
  buildAuthorAttestationTypedData, parseAssertionSealQuads,
  contextGraphDataUri,
  contextGraphMetaUri,
  contextGraphSubGraphUri,
  createGraphKnowledgeAssetScope,
  generateEd25519Keypair,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, PrivateContentStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGPublisher, computeFlatKCRootV10, computeStructuredKCRootV10, computePrivateRootV10, assertionLifecycleWriteLockKey, readAssertionLifecycleCandidates } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { DKGAgent } from '../src/dkg-agent.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { stubAgent } from './_helpers/foreign-author-resolution-fixtures.js';

const CG = 'finalize-version-gap';
const NAME = 'abandoned-update';
const CHAIN_ID = 'mock:31337';
const EVM_CHAIN_ID = 31337n;
const KAV_ADDRESS = '0x1111111111111111111111111111111111111111';
const WALLET = new ethers.Wallet(
  '0x59c6995e998f97a5a0044976f7d4b21ddc10b15f2b79366a0a69c3fcf4e7f5c2',
);
const AUTHOR = WALLET.address;
const DKG = 'http://dkg.io/ontology/';
const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';

type Seal = {
  assertionVersion: string;
  kaUal: string;
  reservedKaId: bigint;
  merkleRoot: Uint8Array;
};

function q(subject: string, predicate: string, object: string, graph = ''): Quad {
  return { subject, predicate, object, graph };
}

function content(label: string): Quad[] {
  return [q('urn:abandoned:asset', 'urn:value', `"${label}"`)];
}

function int(value: bigint | number): string {
  return `"${value.toString()}"^^<${XSD_INTEGER}>`;
}

async function makeAgent(store: OxigraphStore, writeLocks = new Map<string, Promise<void>>()) {
  const chain = {
    chainId: CHAIN_ID,
    getEvmChainId: async () => EVM_CHAIN_ID,
    getKnowledgeAssetsLifecycleAddress: async () => KAV_ADDRESS,
    hasContractCode: async () => false,
  };
  const agent = stubAgent(store, AUTHOR);
  agent.chain = chain;
  agent.publisher = new DKGPublisher({
    store,
    chain: chain as never,
    eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(),
    writeLocks,
  });
  agent.kaNumberAllocator = makeTestKaNumberAllocator();
  agent.reconciledKaAuthors = new Set<string>();
  agent.localAgents = new Map();
  return agent as DKGAgent & any;
}

/** Sign the author attestation with a fixed key, exactly like a self-sovereign caller. */
async function signTypedData(typedData: any) {
  const signed = ethers.Signature.from(
    await WALLET.signTypedData(typedData.domain, typedData.types, typedData.message),
  );
  return { r: ethers.getBytes(signed.r), vs: ethers.getBytes(signed.yParityAndS) };
}

async function finalize(agent: any, subGraphName?: string, extra: Record<string, unknown> = {}): Promise<Seal> {
  return await agent.assertion.finalize(CG, NAME, {
    subGraphName,
    authorAgentAddress: AUTHOR,
    authorSignTypedData: signTypedData,
    ...extra,
  }) as Seal;
}

async function draft(agent: any, label: string, subGraphName?: string): Promise<void> {
  await agent.assertion.write(CG, NAME, content(label), { subGraphName });
}

async function lifecycleVersions(store: OxigraphStore, subGraphName?: string): Promise<string[]> {
  const result = await store.query(
    `SELECT ?v WHERE { GRAPH <${contextGraphMetaUri(CG)}> { <${assertionLifecycleUri(CG, AUTHOR, NAME, subGraphName)}> <${DKG}assertionVersion> ?v } }`,
  );
  return result.type === 'bindings'
    ? result.bindings.map((row) => String(row['v']).replace(/^"/, '').replace(/"(\^\^<[^>]+>)?$/, ''))
    : [];
}

/**
 * Leave the store exactly as a confirmed publish of `seal` leaves it: the sealed content in the
 * VM graph, the lifecycle VM pointer, and the confirmed KA-UAL record `update()` validates.
 */
async function seedPublished(
  store: OxigraphStore,
  agent: any,
  seal: Seal,
  opts: { subGraphName?: string; status?: string; record?: boolean } = {},
): Promise<void> {
  const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
  const vmGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope, opts.subGraphName);
  const sealed = await agent.publisher.assertionQuery(CG, NAME, AUTHOR, opts.subGraphName);
  await store.insert(sealed.map((quad: Quad) => ({ ...quad, graph: vmGraph })));
  await applyPublishedNamedKaVmLifecycle(store, {
    contextGraphId: CG,
    agentAddress: AUTHOR,
    name: NAME,
    subGraphName: opts.subGraphName,
    publishedUal: seal.kaUal,
    merkleRoot: ethers.hexlify(seal.merkleRoot),
    packedKaId: seal.reservedKaId,
  });
  if (opts.record === false) return;
  await seedConfirmedRecord(store, seal, opts);
}

/** The confirmed KA record `update()` validates: every row, so it can really answer. */
async function seedConfirmedRecord(
  store: OxigraphStore,
  seal: Seal,
  opts: { subGraphName?: string; status?: string; version?: number | string } = {},
): Promise<void> {
  const metaGraph = contextGraphMetaUri(CG);
  const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
  const vmGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope, opts.subGraphName);
  await store.insert([
    q(seal.kaUal, `${DKG}contentScopeVersion`, int(GRAPH_KA_CONTENT_SCOPE_VERSION), metaGraph),
    q(seal.kaUal, `${DKG}kaUal`, seal.kaUal, metaGraph),
    q(seal.kaUal, `${DKG}assertionVersion`, int(opts.version ?? seal.assertionVersion), metaGraph),
    q(seal.kaUal, `${DKG}batchId`, int(seal.reservedKaId), metaGraph),
    q(seal.kaUal, `${DKG}status`, `"${opts.status ?? 'confirmed'}"`, metaGraph),
    q(seal.kaUal, `${DKG}contextGraph`, contextGraphDataUri(CG), metaGraph),
    q(seal.kaUal, `${DKG}assertionGraph`, vmGraph, metaGraph),
  ]);
}

async function registerSubGraph(store: OxigraphStore, subGraphName: string): Promise<void> {
  const metaGraph = contextGraphMetaUri(CG);
  const subGraphUri = contextGraphSubGraphUri(CG, subGraphName);
  await store.createGraph(metaGraph);
  await store.insert([
    q(subGraphUri, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}SubGraph`, metaGraph),
    q(subGraphUri, 'http://schema.org/name', `"${subGraphName}"`, metaGraph),
    q(subGraphUri, `${DKG}createdBy`, 'did:dkg:agent:test-agent', metaGraph),
  ]);
}

/** create + write(A) + finalize(A) + "A is published and confirmed" at version 1. */
async function publishedKa(opts: { subGraphName?: string; status?: string; record?: boolean } = {}) {
  const store = new OxigraphStore();
  if (opts.subGraphName) await registerSubGraph(store, opts.subGraphName);
  const agent = await makeAgent(store);
  await agent.assertion.create(CG, NAME, { subGraphName: opts.subGraphName });
  await draft(agent, 'A', opts.subGraphName);
  const sealA = await finalize(agent, opts.subGraphName);
  expect(sealA.assertionVersion).toBe('1');
  await seedPublished(store, agent, sealA, opts);
  return { store, agent, sealA };
}

/** Re-open the published content as an editable draft, edit it and finalize the edit. */
async function editAndFinalize(agent: any, label: string, subGraphName?: string, extra: Record<string, unknown> = {}) {
  await agent.assertion.pullFrom(CG, NAME, 'vm', { subGraphName, onConflict: 'replace' });
  await draft(agent, label, subGraphName);
  return await finalize(agent, subGraphName, extra);
}

describe('GH#2958 finalize numbers a draft of a published KA from the confirmed version', () => {
  it('numbers the first update of a published KA confirmed + 1', async () => {
    const { agent, store } = await publishedKa();
    const sealB = await editAndFinalize(agent, 'B');
    expect(sealB.assertionVersion).toBe('2');
    expect(await lifecycleVersions(store)).toEqual(['2']);
  });

  it('an abandoned finalized update does not burn its number: the next draft is confirmed + 1 again', async () => {
    const { agent, store } = await publishedKa();
    const sealB = await editAndFinalize(agent, 'B'); // finalized, never published: abandoned
    expect(sealB.assertionVersion).toBe('2');

    const sealC = await editAndFinalize(agent, 'C');
    // The lifecycle row is "last finalized"; update() needs the confirmed version (1) + 1.
    expect(sealC.assertionVersion).toBe('2');
    expect(sealC.kaUal).toBe(sealB.kaUal);
    expect(await lifecycleVersions(store)).toEqual(['2']);
  });

  it('stays at confirmed + 1 across any number of abandoned drafts', async () => {
    const { agent } = await publishedKa();
    for (const label of ['B', 'C', 'D', 'E']) {
      expect((await editAndFinalize(agent, label)).assertionVersion).toBe('2');
    }
  });

  it('numbers a sub-graph KA the same way', async () => {
    const { agent } = await publishedKa({ subGraphName: 'notes' });
    expect((await editAndFinalize(agent, 'B', 'notes')).assertionVersion).toBe('2');
    expect((await editAndFinalize(agent, 'C', 'notes')).assertionVersion).toBe('2');
  });

  it('derives the same number on the pre-signed author branch', async () => {
    const { agent, sealA } = await publishedKa();
    expect((await editAndFinalize(agent, 'B')).assertionVersion).toBe('2');

    // C is finalized with an attestation signed up front over the exact content it will seal
    // (pull-from re-seeds the published content A, the edit adds C).
    await agent.assertion.pullFrom(CG, NAME, 'vm', { onConflict: 'replace' });
    await draft(agent, 'C');
    const merkleRoot = computeFlatKCRootV10([...content('A'), ...content('C')], []);
    const typedData = buildAuthorAttestationTypedData({
      chainId: EVM_CHAIN_ID,
      kav10Address: KAV_ADDRESS,
      merkleRoot,
      authorAddress: AUTHOR,
      reservedKaId: sealA.reservedKaId,
      schemeVersion: AUTHOR_SCHEME_VERSION_V1,
    });
    const signature = await signTypedData(typedData);
    const preSignedAuthorAttestation = {
      address: AUTHOR, reservedKaId: sealA.reservedKaId, expectedMerkleRoot: merkleRoot,
      signature, schemeVersion: AUTHOR_SCHEME_VERSION_V1,
    };
    const mutable = { ...preSignedAuthorAttestation, expectedMerkleRoot: new Uint8Array(merkleRoot),
      signature: { r: new Uint8Array(signature.r), vs: new Uint8Array(signature.vs) } };
    const selection = { subGraphName: undefined as string | undefined, preSignedAuthorAttestation: mutable };
    const sealing = agent.assertion.finalize(CG, NAME, selection);
    // Lane resolution crosses an await before the seal write.
    selection.subGraphName = 'other';
    mutable.expectedMerkleRoot.fill(0);
    mutable.signature.r.fill(0);
    mutable.signature.vs.fill(0);
    const sealC = await sealing;
    expect(ethers.hexlify(sealC.merkleRoot)).toBe(ethers.hexlify(merkleRoot));
    const persistedSignature = async () => {
      const subject = sealC.assertionUri;
      const rows = await agent.store.query(`CONSTRUCT { <${subject}> ?p ?o } WHERE {
        GRAPH <${contextGraphMetaUri(CG)}> { <${subject}> ?p ?o }
      }`);
      const saved = rows.type === 'quads' && parseAssertionSealQuads(rows.quads, subject);
      if (!saved) throw new Error('Expected an active signed seal');
      return [ethers.hexlify(saved.authorAttestationR), ethers.hexlify(saved.authorAttestationVS)];
    };
    const expectedSignature = [ethers.hexlify(signature.r), ethers.hexlify(signature.vs)];
    expect(await persistedSignature()).toEqual(expectedSignature);
    const retry = await agent.assertion.finalize(CG, NAME, { preSignedAuthorAttestation });
    expect(retry.eip712Digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(retry.eip712Digest).toBe(sealC.eip712Digest);
    const bytes = secp256k1.sign(ethers.getBytes(retry.eip712Digest), ethers.getBytes(WALLET.privateKey), {
      format: 'recovered', prehash: false, extraEntropy: true,
    });
    const vs = bytes.slice(33);
    vs[0] = vs[0]! | (bytes[0]! << 7);
    const alternate = { r: bytes.slice(1, 33), vs };
    expect(alternate.r).not.toEqual(signature.r);
    const resigned = await agent.assertion.finalize(CG, NAME, {
      preSignedAuthorAttestation: { ...preSignedAuthorAttestation, signature: alternate },
    });
    expect(resigned.eip712Digest).toBe(sealC.eip712Digest);
    expect(await persistedSignature()).toEqual(expectedSignature);
    const contract = vi.spyOn(agent.chain, 'hasContractCode').mockResolvedValue(true);
    try {
      await expect(agent.assertion.finalize(CG, NAME, {
        preSignedAuthorAttestation: { ...preSignedAuthorAttestation, signature: alternate },
      })).rejects.toThrow(/does not match existing seal/);
      expect(contract).toHaveBeenCalled();
      const original = await agent.assertion.finalize(CG, NAME, { preSignedAuthorAttestation });
      expect(original.eip712Digest).toBe(sealC.eip712Digest);
      expect(await persistedSignature()).toEqual(expectedSignature);
    } finally { contract.mockRestore(); }
    for (const change of [
      { reservedKaId: sealA.reservedKaId + 1n },
      { signature: { ...signature, r: new Uint8Array(32) } },
      { signature: { ...signature, vs: new Uint8Array(32) } },
      { expectedMerkleRoot: undefined, signature: await signTypedData({
        ...typedData, message: { ...typedData.message, merkleRoot: '0x' + 'aa'.repeat(32) },
      }) },
    ]) {
      await expect(agent.assertion.finalize(CG, NAME, {
        preSignedAuthorAttestation: { ...preSignedAuthorAttestation, ...change },
      })).rejects.toThrow(/does not match existing seal/);
    }
    expect(sealC.assertionVersion).toBe('2');
  });

  it('an idempotent re-finalize of an unchanged seal returns its stored number', async () => {
    const { agent } = await publishedKa();
    const sealB = await editAndFinalize(agent, 'B');
    const again = await finalize(agent);
    expect(again.assertionVersion).toBe(sealB.assertionVersion);
    expect(again.merkleRoot).toEqual(sealB.merkleRoot);
  });

  it('a never-published KA keeps reusing its number (mints are always version 1)', async () => {
    const store = new OxigraphStore();
    const agent = await makeAgent(store);
    await agent.assertion.create(CG, NAME);
    await draft(agent, 'first');
    expect((await finalize(agent)).assertionVersion).toBe('1');
    await agent.assertion.discard(CG, NAME);
    await agent.assertion.create(CG, NAME);
    await draft(agent, 'second');
    expect((await finalize(agent)).assertionVersion).toBe('1');
    expect(await lifecycleVersions(store)).toEqual(['1']);
  });

  describe('when the confirmed record cannot answer, finalize keeps the previous formula (it never starts failing)', () => {
    it('record not materialised locally: last finalized + 1', async () => {
      const { agent } = await publishedKa({ record: false });
      expect((await editAndFinalize(agent, 'B')).assertionVersion).toBe('2');
      expect((await editAndFinalize(agent, 'C')).assertionVersion).toBe('3');
    });

    // The update path never writes a `tentative` record before its transaction, so this models a
    // record that exists but is not confirmed (e.g. a sync-lane publish that has not confirmed),
    // not an update still in flight; the in-flight overlap is the "below confirmed + 1" row below.
    it('record not confirmed (status tentative): last finalized + 1', async () => {
      const { agent } = await publishedKa({ status: 'tentative' });
      expect((await editAndFinalize(agent, 'B')).assertionVersion).toBe('2');
      expect((await editAndFinalize(agent, 'C')).assertionVersion).toBe('3');
    });

    it('record ambiguous (two statuses): last finalized + 1', async () => {
      const { store, agent, sealA } = await publishedKa();
      await store.insert([q(sealA.kaUal, `${DKG}status`, '"tentative"', contextGraphMetaUri(CG))]);
      expect((await editAndFinalize(agent, 'B')).assertionVersion).toBe('2');
      expect((await editAndFinalize(agent, 'C')).assertionVersion).toBe('3');
    });

    it('record legacy (content scope 1): last finalized + 1', async () => {
      const { store, agent, sealA } = await publishedKa();
      const metaGraph = contextGraphMetaUri(CG);
      await store.deleteByPattern({ graph: metaGraph, subject: sealA.kaUal, predicate: `${DKG}contentScopeVersion` });
      await store.insert([q(sealA.kaUal, `${DKG}contentScopeVersion`, int(1), metaGraph)]);
      expect((await editAndFinalize(agent, 'B')).assertionVersion).toBe('2');
      expect((await editAndFinalize(agent, 'C')).assertionVersion).toBe('3');
    });
  });

  it('a store failure while reading the confirmed record fails the finalize and writes nothing', async () => {
    const { store, agent, sealA } = await publishedKa();
    const sealB = await editAndFinalize(agent, 'B');
    await agent.assertion.pullFrom(CG, NAME, 'vm', { onConflict: 'replace' });
    await draft(agent, 'C');

    const realQuery = store.query.bind(store);
    store.query = (async (sparql: string, options?: { source?: string }) => {
      if (options?.source === 'agent.publish.rootlessUpdate.currentMetadata') {
        throw new Error('store queue wait timeout');
      }
      return realQuery(sparql, options as never);
    }) as typeof store.query;
    const wmBefore = await agent.publisher.assertionQuery(CG, NAME, AUTHOR);
    await expect(finalize(agent)).rejects.toThrow(/store queue wait timeout/);
    store.query = realQuery as typeof store.query;

    // No seal was written for C, the lifecycle counter is untouched and the draft is intact.
    expect(await lifecycleVersions(store)).toEqual([sealB.assertionVersion]);
    expect(await agent.publisher.assertionQuery(CG, NAME, AUTHOR)).toEqual(wmBefore);
    expect(sealA.assertionVersion).toBe('1');
    // ... and finalize works again once the store recovers.
    expect((await finalize(agent)).assertionVersion).toBe('2');
  });
});

/** Make the confirmed record say `version` (as if that update had been published meanwhile). */
async function setConfirmedRecord(
  store: OxigraphStore,
  sealA: Seal,
  patch: { version?: number; status?: string },
): Promise<void> {
  const metaGraph = contextGraphMetaUri(CG);
  for (const [predicate, object] of [
    ['assertionVersion', patch.version === undefined ? undefined : int(patch.version)],
    ['status', patch.status === undefined ? undefined : `"${patch.status}"`],
  ] as const) {
    if (object === undefined) continue;
    await store.deleteByPattern({ graph: metaGraph, subject: sealA.kaUal, predicate: `${DKG}${predicate}` });
    await store.insert([q(sealA.kaUal, `${DKG}${predicate}`, object, metaGraph)]);
  }
}

async function share(agent: any, subGraphName?: string): Promise<void> {
  await agent.publisher.assertionPromote(CG, NAME, AUTHOR, { subGraphName });
}

async function enqueueIntent(agent: any, subGraphName?: string) {
  return await agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME, {
    agentAddress: AUTHOR,
    ...(subGraphName ? { subGraphName } : {}),
  });
}

describe('GH#2958 enqueue refuses a seal that is not confirmed + 1 (typed, before any job exists)', () => {
  /** A seal the old numbering produced: finalized while the confirmed record could not answer. */
  async function staleSeal(opts: { subGraphName?: string } = {}) {
    const ka = await publishedKa({ status: 'tentative', ...opts });
    await editAndFinalize(ka.agent, 'B', opts.subGraphName); // abandoned: numbered 2
    const sealC = await editAndFinalize(ka.agent, 'C', opts.subGraphName); // numbered 3
    expect(sealC.assertionVersion).toBe('3');
    await setConfirmedRecord(ka.store, ka.sealA, { status: 'confirmed' }); // the record can answer now: 1
    await share(ka.agent, opts.subGraphName);
    return { ...ka, sealC };
  }

  it('accepts a seal numbered confirmed + 1', async () => {
    const { agent, store } = await publishedKa();
    await editAndFinalize(agent, 'B');
    await editAndFinalize(agent, 'C');
    await share(agent);
    const intent = await enqueueIntent(agent);
    expect(intent.assertionVersion).toBe('2');
    expect(await lifecycleVersions(store)).toEqual(['2']);
  });

  it('refuses a seal numbered above confirmed + 1 and says how to recover', async () => {
    const { agent } = await staleSeal();
    const error = await enqueueIntent(agent).catch((err: unknown) => err) as Error & { code?: string };
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('PUBLISH_INTENT_STALE');
    expect(error.message).toMatch(/numbered 3/);
    expect(error.message).toMatch(/next publishable version is 2/);
    expect(error.message).toMatch(/confirmed version is 1/);
    expect(error.message).toMatch(/pull-from \(layer "swm"/);
  });

  it('refuses a seal numbered below confirmed + 1 and points at the published version instead', async () => {
    const { agent, store, sealA } = await publishedKa();
    await editAndFinalize(agent, 'C'); // numbered 2 (the record still said confirmed 1)
    await share(agent);
    // The overlap: another update of the same KA was in flight when C was finalized, and landed
    // first (or was synced from another node). C is now one number short.
    await setConfirmedRecord(store, sealA, { version: 2 });
    const error = await enqueueIntent(agent).catch((err: unknown) => err) as Error & { code?: string };
    expect(error.code).toBe('PUBLISH_INTENT_STALE');
    expect(error.message).toMatch(/numbered 2/);
    expect(error.message).toMatch(/next publishable version is 3/);
    expect(error.message).toMatch(/pull-from \(layer "vm"/);
  });

  it('refuses a stale sub-graph seal too', async () => {
    const { agent } = await staleSeal({ subGraphName: 'notes' });
    await expect(enqueueIntent(agent, 'notes')).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
  });

  it('does not judge what it cannot read: an unresolvable confirmed record leaves the call to update()', async () => {
    const ka = await publishedKa({ record: false });
    await editAndFinalize(ka.agent, 'B');
    expect((await editAndFinalize(ka.agent, 'C')).assertionVersion).toBe('3');
    await share(ka.agent);
    expect((await enqueueIntent(ka.agent)).assertionVersion).toBe('3');
  });

  it('never judges a mint, whatever record exists', async () => {
    const store = new OxigraphStore();
    const agent = await makeAgent(store);
    await agent.assertion.create(CG, NAME);
    await draft(agent, 'first');
    const seal = await finalize(agent);
    // A record complete enough to answer (confirmed v5), with no VM pointer: a mint is not judged.
    await seedConfirmedRecord(store, seal, { version: 5 });
    await share(agent);
    expect((await enqueueIntent(agent)).assertionVersion).toBe('1');
  });

  it('recovery: re-open from the shared copy, finalize again (now confirmed + 1), share, enqueue', async () => {
    const { agent, store } = await staleSeal();
    await expect(enqueueIntent(agent)).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });

    await agent.assertion.pullFrom(CG, NAME, 'swm');
    expect((await finalize(agent)).assertionVersion).toBe('2');
    await share(agent);
    expect((await enqueueIntent(agent)).assertionVersion).toBe('2');
    expect(await lifecycleVersions(store)).toEqual(['2']);
  });
});

// A reused number is also the key of the private partition (`.../assertions/{version}`), so a
// replacement draft replaces the private payload sealed under it. Pinned here, with the limit
// that follows from it, so a change to that layout (tracked in #2964) has to update this on purpose.
describe('GH#2958 a replacement draft reuses its number and therefore its private partition (tracked in #2964)', () => {
  const secret = (label: string) => q('urn:abandoned:asset', 'urn:secret', `"${label}"`);

  /** B (public + private) finalized and shared at number 2, then re-opened from SWM and edited into C. */
  async function sharedPrivateDraftThenEditedReplacement() {
    const ka = await publishedKa();
    await ka.agent.assertion.pullFrom(CG, NAME, 'vm', { onConflict: 'replace' });
    await draft(ka.agent, 'B');
    await ka.agent.publisher.assertionWritePrivate(CG, NAME, AUTHOR, [secret('private B')]);
    expect((await finalize(ka.agent)).assertionVersion).toBe('2');
    await share(ka.agent);
    await ka.agent.assertion.pullFrom(CG, NAME, 'swm', { onConflict: 'replace' });
    await draft(ka.agent, 'C');
    await ka.agent.publisher.assertionWritePrivate(CG, NAME, AUTHOR, [secret('private C')]);
    return ka;
  }

  it('the replacement is sealed, shared and enqueued with its own private content', async () => {
    const { agent, sealA } = await sharedPrivateDraftThenEditedReplacement();
    const sealC = await finalize(agent);
    expect(sealC.assertionVersion).toBe('2');
    await share(agent);
    const intent = await enqueueIntent(agent);
    expect(intent.assertionVersion).toBe('2');
    const privateStore = new PrivateContentStore(agent.store, new GraphManager(agent.store));
    const sealed = (await privateStore.getKnowledgeAssetPrivateTriples(
      CG,
      createGraphKnowledgeAssetScope(sealC.kaUal, '2'),
    )).map((quad) => quad.object);
    expect(sealed).toContain('"private C"');
    expect(intent.privateTripleCount).toBe(sealed.length);
    // The confirmed version keeps its own (empty) private partition: it is a different number.
    expect(await privateStore.getKnowledgeAssetPrivateTriples(
      CG,
      createGraphKnowledgeAssetScope(sealA.kaUal, '1'),
    )).toEqual([]);
  });

  it('LIMIT: finalizing the replacement without sharing it replaces the shared draft\'s private payload; re-opening that draft fails closed', async () => {
    const { agent } = await sharedPrivateDraftThenEditedReplacement();
    expect((await finalize(agent)).assertionVersion).toBe('2');
    // Nothing is corrupted or published wrongly - but B's private content is no longer recoverable.
    await expect(agent.assertion.pullFrom(CG, NAME, 'swm', { onConflict: 'replace' }))
      .rejects.toThrow(/private triple-count mismatch/);
  });
});

describe('conditional finalization of an existing shared asset', () => {
  async function workingCopy(privateValue?: string) {
    const store = new OxigraphStore();
    const writeLocks = new Map<string, Promise<void>>();
    const agent = await makeAgent(store, writeLocks);
    await agent.assertion.create(CG, NAME);
    await draft(agent, 'base');
    const source = await finalize(agent);
    await share(agent);
    await agent._stampSwmPointer(CG, NAME, AUTHOR);
    await agent.assertion.pullFrom(CG, NAME, 'swm', { onConflict: 'replace' });
    await draft(agent, 'edit');
    if (privateValue) await agent.publisher.assertionWritePrivate(CG, NAME, AUTHOR, content(privateValue));
    const history = () => agent.assertion.history(CG, NAME, { agentAddress: AUTHOR });
    const before = await history();
    const publicRows = await agent.publisher.assertionQuery(CG, NAME, AUTHOR);
    const privateRows = await agent.publisher.assertionQueryPrivate(CG, NAME, AUTHOR);
    const rootFor = (rows: Quad[]) => {
      const privateRoot = computePrivateRootV10(rows);
      return ethers.hexlify(computeStructuredKCRootV10(publicRows, privateRoot ? [privateRoot] : []).root);
    };
    const guard = {
      expectedAuthorAddress: AUTHOR,
      expectedWmAssertionGraph: before.assertionGraph,
      expectedPredecessor: { reservedUal: source.kaUal, swmAssertionRoot: ethers.hexlify(source.merkleRoot) },
      expectedTarget: { merkleRoot: rootFor(privateRows), publicTripleCount: publicRows.length, privateTripleCount: privateRows.length },
    };
    return { store, agent, source, history, before, rootFor, guard, writeLocks };
  }

  it('compares both complete RDF partitions and predecessor, then returns the same seal on retry', async () => {
    const { agent, history, before, guard, source, rootFor } = await workingCopy('secret');
    for (const stale of [
      { ...guard, expectedTarget: { ...guard.expectedTarget, privateTripleCount: 0 } },
      { ...guard, expectedTarget: { ...guard.expectedTarget, merkleRoot: rootFor(content('different secret')) } },
      { ...guard, expectedTarget: { ...guard.expectedTarget, publicTripleCount: guard.expectedTarget.publicTripleCount + 1 } },
      { ...guard, expectedPredecessor: { ...guard.expectedPredecessor, shareOperationId: 'another-operation' } },
      { ...guard, expectedPredecessor: { ...guard.expectedPredecessor, swmAssertionRoot: guard.expectedTarget.merkleRoot } },
      { ...guard, expectedPredecessor: { ...guard.expectedPredecessor, vmAssertionRoot: guard.expectedTarget.merkleRoot } },
      { ...guard, expectedWmAssertionGraph: 'urn:unrelated' },
    ]) {
      await expect(finalize(agent, undefined, { guard: stale })).rejects.toMatchObject({ code: 'FINALIZE_PRECONDITION_FAILED' });
      expect(await history()).toEqual(before);
    }
    const sealed = await finalize(agent, undefined, { guard });
    expect(sealed).toMatchObject({ kaUal: source.kaUal, guardedOutcome: 'sealed', privateTripleCount: 1 });
    const again = await finalize(agent, undefined, { guard });
    expect(again).toMatchObject({ ...sealed, guardedOutcome: 'already_sealed' });
  });

  it('prepares from the validated reservation and independently rechecks it before writing', async () => {
    const { agent, store, guard } = await workingCopy();
    const query = vi.spyOn(store, 'query');
    await finalize(agent, undefined, { guard });
    const sources = query.mock.calls.map(([, options]) => options?.source);
    expect(sources.filter(source => source === 'agent.finalizeGuard.promotedOperation')).toHaveLength(2);
    expect(sources).not.toContain('agent.assertionFinalize.lifecycleScope');
    expect(sources).not.toContain('agent.assertionFinalize.existingKaId');
    expect(sources).not.toContain('agent.assertionFinalize.reservedUal');
  });

  it('keeps nested finalize preconditions fixed while resolving the author', async () => {
    const { agent, guard, before, history } = await workingCopy();
    const original = guard.expectedTarget.publicTripleCount;
    guard.expectedTarget.publicTripleCount++;
    const invalid = finalize(agent, undefined, { guard });
    guard.expectedTarget.publicTripleCount = original;
    await expect(invalid).rejects.toMatchObject({ code: 'FINALIZE_PRECONDITION_FAILED' });
    expect(await history()).toEqual(before);
    const valid = finalize(agent, undefined, { guard });
    guard.expectedPredecessor.swmAssertionRoot = '0x' + '00'.repeat(32);
    await expect(valid).resolves.toMatchObject({ guardedOutcome: 'sealed' });
  });

  it('uses the latest retained promotion event when the lifecycle has no operation field', async () => {
    const { agent, store, guard, source } = await workingCopy();
    const graph = contextGraphMetaUri(CG);
    const subject = assertionLifecycleUri(CG, AUTHOR, NAME);
    const prov = 'http://www.w3.org/ns/prov#';
    const event = (id: string, date: string) => [
      q('urn:event:' + id, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', DKG + 'AssertionPromoted', graph),
      q('urn:event:' + id, prov + 'used', subject, graph),
      q('urn:event:' + id, prov + 'startedAtTime', '"' + date + '"^^<http://www.w3.org/2001/XMLSchema#dateTime>', graph),
      q('urn:event:' + id, DKG + 'shareOperationId', '"' + id + '"', graph),
    ];
    await store.insert([...event('old', '2026-01-01T01:00:00Z'), ...event('share/op+1', '2026-01-01T02:00:00Z')]);
    const withOperation = (id: string) => ({ guard: { ...guard,
      expectedPredecessor: { ...guard.expectedPredecessor, shareOperationId: id } } });
    const snapshot = await storeSnapshot(store);
    for (const stale of [{ guard }, withOperation('old'), withOperation('share%2Fop%2B1')]) {
      await expect(finalize(agent, undefined, stale)).rejects.toMatchObject({ code: 'FINALIZE_PRECONDITION_FAILED' });
      expect(await storeSnapshot(store)).toEqual(snapshot);
    }
    await expect(finalize(agent, undefined, withOperation('share/op+1'))).resolves.toMatchObject({
      kaUal: source.kaUal, guardedOutcome: 'sealed',
    });
  });

  it('requires the current share operation and VM pointer when they exist', async () => {
    const { agent, store, guard } = await workingCopy();
    const subject = assertionLifecycleUri(CG, AUTHOR, NAME);
    const graph = contextGraphMetaUri(CG);
    const vmRoot = '0x' + 'aa'.repeat(32);
    const operation = ' share/op+🌍'.padEnd(256, ' ');
    await store.insert([
      q(subject, DKG + 'shareOperationId', JSON.stringify(operation), graph),
      q(subject, DKG + 'vmCurrentAssertion', '"' + vmRoot.slice(2) + '"', graph),
    ]);
    const predecessor = { ...guard.expectedPredecessor, vmAssertionRoot: vmRoot, shareOperationId: operation };
    await expect(finalize(agent, undefined, { guard: { ...guard,
      expectedPredecessor: { ...predecessor, shareOperationId: operation.trim() } } }))
      .rejects.toMatchObject({ code: 'FINALIZE_PRECONDITION_FAILED' });
    for (const absent of ['vmAssertionRoot', 'shareOperationId'] as const) {
      const { [absent]: _missing, ...rest } = predecessor;
      await expect(finalize(agent, undefined, { guard: { ...guard, expectedPredecessor: rest } }))
        .rejects.toMatchObject({ code: 'FINALIZE_PRECONDITION_FAILED' });
    }
    expect(await finalize(agent, undefined, { guard: { ...guard, expectedPredecessor: predecessor } }))
      .toMatchObject({ guardedOutcome: 'sealed' });
  });

  it('requires an existing unambiguous asset and never allocates a new number', async () => {
    const { agent, store, guard } = await workingCopy();
    const allocate = vi.spyOn(agent.kaNumberAllocator, 'allocate');
    await expect(agent.assertion.finalize(CG, 'missing', { agentAddress: AUTHOR, guard })).rejects.toMatchObject({ code: 'FINALIZE_PRECONDITION_FAILED' });
    expect(await agent.assertion.history(CG, 'missing')).toBeNull();
    await store.insert([q(assertionLifecycleUri(CG, AUTHOR, NAME), DKG + 'swmCurrentAssertion', '"' + 'aa'.repeat(32) + '"', contextGraphMetaUri(CG))]);
    await expect(finalize(agent, undefined, { guard })).rejects.toMatchObject({ code: 'FINALIZE_PRECONDITION_FAILED' });
    expect(allocate).not.toHaveBeenCalled();
  });

  it('seals replacement C on the same asset after abandoning B and reopening published A', async () => {
    const { agent, sealA } = await publishedKa();
    const sealB = await editAndFinalize(agent, 'B');
    await agent.assertion.pullFrom(CG, NAME, 'vm', { onConflict: 'replace' });
    await draft(agent, 'C');
    const history = await agent.assertion.history(CG, NAME, { agentAddress: AUTHOR });
    const predecessor = ethers.hexlify(sealA.merkleRoot);
    const target = ethers.hexlify(computeStructuredKCRootV10([...content('A'), ...content('C')], []).root);
    expect(history.wmCurrentAssertion).toContain(ethers.hexlify(sealB.merkleRoot).slice(2));
    const result = await finalize(agent, undefined, { guard: {
      expectedAuthorAddress: AUTHOR, expectedWmAssertionGraph: history.assertionGraph,
      expectedPredecessor: { reservedUal: sealA.kaUal, vmAssertionRoot: predecessor, swmAssertionRoot: predecessor },
      expectedTarget: { merkleRoot: target, publicTripleCount: 2, privateTripleCount: 0 },
    } });
    expect(result).toMatchObject({ kaUal: sealA.kaUal, assertionVersion: '2', guardedOutcome: 'sealed' });
    expect(ethers.hexlify(result.merkleRoot)).toBe(target);
  });

  it('rejects two valid case-equivalent owner records without allocating or writing', async () => {
    const { agent, store, guard } = await workingCopy();
    const readOwners = () => readAssertionLifecycleCandidates(store, CG, AUTHOR, NAME);
    const [original] = await readOwners();
    const other = original!.author === AUTHOR ? AUTHOR.toLowerCase() : AUTHOR;
    const subject = assertionLifecycleUri(CG, other, NAME);
    await store.insert(original!.record.bindings.map(row => q(subject, row.p, row.o, contextGraphMetaUri(CG))));
    const before = await readOwners();
    expect(before).toHaveLength(2);
    const allocate = vi.spyOn(agent.kaNumberAllocator, 'allocate');
    const write = vi.spyOn(store, 'insert');
    await expect(finalize(agent, undefined, { guard })).rejects.toMatchObject({ code: 'FINALIZE_PRECONDITION_FAILED' });
    expect(write).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
    expect(await readOwners()).toEqual(before);
  });

  async function storeSnapshot(store: OxigraphStore) {
    const rows = await store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    if (rows.type !== 'bindings') throw new Error('expected all graph bindings');
    return { graphs: (await store.listGraphs()).sort(), rows: rows.bindings };
  }

  function pausedSigner() {
    let entered!: () => void;
    let finish!: () => void;
    const signing = new Promise<void>(resolve => { entered = resolve; });
    const proceed = new Promise<void>(resolve => { finish = resolve; });
    return { signing, finish, sign: async (data: unknown) => {
      entered();
      await proceed;
      return signTypedData(data);
    } };
  }

  it('refuses a VM predecessor that changes during signing before any seal is committed', async () => {
    const { agent, store, guard } = await workingCopy('secret');
    const signer = pausedSigner();
    const attempt = finalize(agent, undefined, { guard, authorSignTypedData: signer.sign });
    await signer.signing;
    let before: Awaited<ReturnType<typeof storeSnapshot>>;
    try {
      await store.insert([q(assertionLifecycleUri(CG, AUTHOR, NAME), DKG + 'vmCurrentAssertion',
        '"' + 'bb'.repeat(32) + '"', contextGraphMetaUri(CG))]);
      before = await storeSnapshot(store);
    } finally { signer.finish(); }
    await expect(attempt).rejects.toMatchObject({ code: 'FINALIZE_PRECONDITION_FAILED' });
    expect(await storeSnapshot(store)).toEqual(before);
  });

  it('seals the expected private content before rejecting a concurrent private edit', async () => {
    const { agent, guard, writeLocks } = await workingCopy('secret');
    const signer = pausedSigner();
    const attempt = finalize(agent, undefined, { guard, authorSignTypedData: signer.sign });
    await signer.signing;
    const key = assertionLifecycleWriteLockKey(CG, NAME, AUTHOR);
    const sealGate = writeLocks.get(key);
    const writer = agent.publisher.assertionWritePrivate(CG, NAME, AUTHOR, content('late'));
    const rejection = expect(writer).rejects.toMatchObject({ code: 'KA_ASSERTION_ALREADY_FINALIZED' });
    try {
      // Both calls synchronously install their gate on the same lifecycle key.
      expect(sealGate).toBeDefined();
      expect(writeLocks.get(key)).toBeDefined();
      expect(writeLocks.get(key)).not.toBe(sealGate);
    } finally { signer.finish(); }
    const sealed = await attempt;
    await rejection;
    expect(ethers.hexlify(sealed.merkleRoot)).toBe(guard.expectedTarget.merkleRoot);
    expect(sealed).toMatchObject({ privateTripleCount: 1, guardedOutcome: 'sealed' });
  });

  it('repairs an interrupted stamp from the already durable seal with its original coordinates', async () => {
    const { store, agent, guard, source } = await workingCopy();
    const insert = store.insert.bind(store);
    const stamp = vi.spyOn(store, 'insert').mockImplementation(async rows => {
      if (rows.some(row => row.subject === assertionLifecycleUri(CG, AUTHOR, NAME) && row.predicate === DKG + 'assertionVersion')) {
        throw new Error('interrupted lifecycle stamp');
      }
      return insert(rows);
    });
    try {
      await expect(finalize(agent, undefined, { guard })).rejects.toThrow('interrupted lifecycle stamp');
    } finally { stamp.mockRestore(); }
    const repaired = await finalize(agent, undefined, { guard });
    expect(repaired).toMatchObject({ guardedOutcome: 'already_sealed', kaUal: source.kaUal });
    expect(await lifecycleVersions(store)).toEqual([repaired.assertionVersion]);
  });
});
