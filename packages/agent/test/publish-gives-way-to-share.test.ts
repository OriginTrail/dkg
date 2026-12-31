// SPDX-License-Identifier: Apache-2.0

/**
 * A publish of a new version and a new share of the same asset can wait for the
 * same fence, and are then released at the same moment. The share is the newer
 * content, so the publish gives way: it stages nothing and can be sent again.
 * A share that comes later, while the publish waits for the chain, stays when
 * the publish is confirmed.
 *
 * A real agent, publisher, store, fence and lease, the real promote, and the
 * publish through `update()`. Only the chain's few reads are answered here, and
 * the chain half of an update that gets that far is a stand-in.
 */
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import {
  MemoryLayer,
  assertionLifecycleUri,
  buildUpdateAuthorAttestationTypedData,
  contextGraphDataUri,
  contextGraphMetaUri,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  type AuthorCatalogScopeV1,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, resolveKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { finalizeRootlessAssertionForTest } from '../../publisher/test/_helpers/rootless-lifecycle.js';
import { DKGAgent } from '../src/index.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { INTERNAL_QUEUED_UPDATE_OPERATION, INTERNAL_ROOTLESS_UPDATE_ORIGIN } from '../src/internal/vm-update-markers.js';
import {
  acquireRfc64LegacySwmBoundaryReceiverLeaseV1,
  initializeRfc64LegacySwmBoundaryV1,
} from '../src/rfc64/legacy-swm-boundary-v1.js';

const wallet = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const AUTHOR = wallet.address.toLowerCase();
const CG = `${AUTHOR}/publish-gives-way`;
const NAME = 'asset';
const CHAIN = 'otp:20430';
const LIFECYCLE_CONTRACT = '0x2222222222222222222222222222222222222222';
const UAL = `did:dkg:${CHAIN}/${AUTHOR}/1`;
const KA_ID = (BigInt(AUTHOR) << 96n) | 1n;
const DKG = 'http://dkg.io/ontology/';
const SCOPE = Object.freeze({
  networkId: CHAIN,
  contextGraphId: CG,
  governanceChainId: null,
  governanceContractAddress: null,
  ownershipTransitionDigest: null,
  subGraphName: null,
  authorAddress: AUTHOR,
  era: '0',
  bucketCount: '1',
}) as AuthorCatalogScopeV1;
const quads = (value: string): Quad[] => [
  { subject: 'urn:asset', predicate: 'urn:value', object: `"${value}"`, graph: '' },
];

const roots: string[] = [];
const agents: DKGAgent[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => {})));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function secureDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dkg-publish-gives-way-'));
  await chmod(dir, 0o700);
  roots.push(dir);
  return dir;
}

/** The asset's version 1 is on the chain, its version 2 ("old") is shared and about to be published. */
async function nodeWithSharedVersion() {
  const store = new OxigraphStore();
  const agent = await DKGAgent.create({
    name: 'PublishGivesWayNode',
    dataDir: await secureDir(),
    listenPort: 0,
    listenHost: '127.0.0.1',
    store,
    chainAdapter: Object.assign(new NoChainAdapter(), {
      chainId: CHAIN,
      getEvmChainId: async () => 20430n,
      getKnowledgeAssetsLifecycleAddress: async () => LIFECYCLE_CONTRACT,
      getKnowledgeAssetOwner: async () => wallet.address,
    }),
    nodeRole: 'edge',
    skills: [],
  });
  agents.push(agent);
  // The node is never started, so it has no peer id and no catalog to hand a share to.
  vi.spyOn(agent.node, 'peerId', 'get').mockReturnValue('publisher-peer');
  vi.spyOn(agent, 'retainPreparedSwmObservationV1').mockResolvedValue(undefined);
  await initializeRfc64LegacySwmBoundaryV1(agent, await secureDir(), store);
  const publisher = agent.publisher;
  const chainHalf = vi.spyOn(publisher, 'updateKnowledgeAssetFromStagedSharedWorkingMemoryV1')
    .mockResolvedValue({ status: 'failed' } as never);
  vi.spyOn(agent, '_resolveInlineEncryption').mockResolvedValue({} as never);

  // How often a publish and a share began to wait; each wait goes on to the agent's own.
  const waits = { publish: 0, share: 0 };
  const resolvers = publisher as unknown as Record<string, { awaitAdmission: (input: object) => Promise<void> }>;
  for (const [kind, name] of [
    ['publish', 'resolveDurableRootMaterializationAtomicCompanion'],
    ['share', 'resolveDurableRootPromotionAtomicCompanion'],
  ] as const) {
    const resolver = resolvers[name]!;
    const { awaitAdmission } = resolver;
    resolver.awaitAdmission = (input) => { waits[kind] += 1; return awaitAdmission(input); };
  }

  const metaGraph = contextGraphMetaUri(CG);
  const integer = (value: bigint | number) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
  const row = (subject: string, predicate: string, object: string) => ({ subject, predicate: `${DKG}${predicate}`, object, graph: metaGraph });
  await store.insert([
    row(UAL, 'contentScopeVersion', integer(2)),
    row(UAL, 'kaUal', `"${UAL}"`),
    row(UAL, 'batchId', integer(KA_ID)),
    row(UAL, 'status', '"confirmed"'),
    row(UAL, 'contextGraph', contextGraphDataUri(CG)),
    row(UAL, 'assertionVersion', integer(1)),
    row(UAL, 'assertionGraph', knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(UAL, 1))),
  ]);

  const write = async (value: string) => {
    await publisher.assertionCreate(CG, NAME, AUTHOR);
    const lifecycle = assertionLifecycleUri(CG, AUTHOR, NAME);
    for (const [predicate, object] of [['kaId', integer(1)], ['reservedUal', `"${UAL}"`]] as const) {
      await store.deleteByPattern({ graph: metaGraph, subject: lifecycle, predicate: `${DKG}${predicate}` });
      await store.insert([row(lifecycle, predicate, object)]);
    }
    await publisher.assertionWrite(CG, NAME, AUTHOR, quads(value));
    return finalizeRootlessAssertionForTest({
      publisher: publisher as never, store, contextGraphId: CG, name: NAME, agentAddress: AUTHOR, assertionVersion: 2,
    });
  };
  const share = () => publisher.assertionPromote(CG, NAME, AUTHOR, { publisherPeerId: 'publisher-peer', accessPolicy: 'public' });
  const shareAgain = async (value: string) => {
    await publisher.assertionPullFrom(CG, NAME, AUTHOR, 'swm', { onConflict: 'replace' });
    await publisher.assertionDiscard(CG, NAME, AUTHOR);
    await write(value);
    return share();
  };
  const publish = async (content: Quad[], queued?: string, byName = true) => {
    const newMerkleRoot = computeFlatKCRootV10(content, []);
    const typed = buildUpdateAuthorAttestationTypedData({
      chainId: 20430n, kav10Address: LIFECYCLE_CONTRACT, kaId: KA_ID, newMerkleRoot, authorAddress: wallet.address, schemeVersion: 1,
    });
    const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
    return agent.update(KA_ID, CG, content, [], {
      precomputedUpdateAttestation: {
        expectedNewMerkleRoot: newMerkleRoot,
        authorAddress: wallet.address,
        signature: { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) },
        schemeVersion: 1,
      },
      accessPolicy: 'public',
      ...(byName ? { [INTERNAL_ROOTLESS_UPDATE_ORIGIN]: true } : {}),
      ...(queued === undefined ? {} : {
        [INTERNAL_QUEUED_UPDATE_OPERATION]: { shareOperationId: queued, publisherPeerId: 'publisher-peer' },
      }),
    });
  };
  const waiting = async (kind: 'publish' | 'share', ended: () => unknown) => {
    while (waits[kind] === 0 && ended() === undefined) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const shared = async () => {
    const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(UAL, 2));
    const content = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
    const head = await resolveKnowledgeAssetWorkspaceHead({
      store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: UAL,
    }).catch((error: Error) => error);
    return {
      content: content.type === 'bindings' ? content.bindings.map((binding) => binding['o']) : [],
      operation: head instanceof Error ? head.name : head?.shareOperationId,
      complete: await publisher.hasSwmShareComplete(CG, NAME, AUTHOR),
    };
  };

  const old = await write('old');
  const { shareOperationId } = await share();
  waits.share = 0;
  /** What a publish by name writes after the chain confirmed it. */
  const recordAsPublished = async (content: Quad[]) => {
    await applyPublishedNamedKaVmLifecycle(store, {
      contextGraphId: CG, agentAddress: AUTHOR, name: NAME, publishedUal: UAL,
      merkleRoot: ethers.hexlify(computeFlatKCRootV10(content, [])).slice(2), packedKaId: KA_ID,
    });
    await publisher.clearSwmShareComplete(CG, NAME, AUTHOR);
  };
  const reopen = async () => {
    await publisher.assertionPullFrom(CG, NAME, AUTHOR, 'swm', { onConflict: 'replace' });
    return (await publisher.assertionQuery(CG, NAME, AUTHOR)).map(({ object }) => object);
  };
  return { agent, old, oldOperation: shareOperationId!, publish, shareAgain, waiting, shared, chainHalf, recordAsPublished, reopen };
}

describe('a publish and a new share of its asset behind one fence', () => {
  for (const lane of ['direct', 'queued'] as const) {
    for (const first of ['publish', 'share'] as const) {
      it(`keeps the share when both are released together (${lane}, the ${first} waits first)`, async () => {
        const { agent, old, oldOperation, publish, shareAgain, waiting, shared, chainHalf } = await nodeWithSharedVersion();
        const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(agent, SCOPE);
        const started: Partial<Record<'publish' | 'share', Promise<unknown>>> = {};
        const ended: Partial<Record<'publish' | 'share', unknown>> = {};
        const start = {
          publish: () => publish(old.publicQuads, lane === 'queued' ? oldOperation : undefined),
          share: () => shareAgain('new'),
        };
        for (const kind of first === 'publish' ? ['publish', 'share'] as const : ['share', 'publish'] as const) {
          started[kind] = start[kind]().then((value) => { ended[kind] = value; }, (error) => { ended[kind] = error; });
          await waiting(kind, () => ended[kind]);
          expect(ended[kind]).toBeUndefined();
        }
        lease.release();
        await Promise.all([started.publish, started.share]);

        expect(ended.share).toMatchObject({ promotedCount: 1 });
        expect(ended.publish).toMatchObject({
          code: 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS', sharedDuringWait: true,
        });
        expect(chainHalf).not.toHaveBeenCalled();
        const newOperation = (ended.share as { shareOperationId: string }).shareOperationId;
        expect(await shared()).toEqual({ content: ['"new"'], operation: newOperation, complete: true });

        // The repeat reads the shared content again and gets as far as the chain.
        await publish(quads('new'), lane === 'queued' ? newOperation : undefined);
        expect(chainHalf).toHaveBeenCalledTimes(1);
        expect((await shared()).content).toEqual(['"new"']);
      });
    }
  }
});

describe('a share that is made while an update waits for the chain', () => {
  // Both have version 2: until the update is confirmed, nothing counts the number up.
  it.each([
    ['keeps other content', 'new', ['"new"']],
    ['takes away the content that was just confirmed', 'old', []],
  ])('%s', async (_what, content, left) => {
    const { publish, shareAgain, shared, chainHalf } = await nodeWithSharedVersion();
    let duringTheWait: unknown;
    chainHalf.mockImplementationOnce(async () => {
      await shareAgain(content);
      duringTheWait = (await shared()).content;
      return { status: 'confirmed', kaId: KA_ID, ual: UAL, kaManifest: [] } as never;
    });

    await expect(publish(quads('old'), undefined, false)).resolves.toMatchObject({ status: 'confirmed' });
    expect(duringTheWait).toEqual([`"${content}"`]);
    expect((await shared()).content).toEqual(left);
  });

  it('can still be opened as a draft once the update is recorded as published', async () => {
    const { publish, shareAgain, chainHalf, recordAsPublished, reopen } = await nodeWithSharedVersion();
    chainHalf.mockImplementationOnce(async () => {
      await shareAgain('new');
      return { status: 'confirmed', kaId: KA_ID, ual: UAL, kaManifest: [] } as never;
    });
    await publish(quads('old'), undefined, false);
    await recordAsPublished(quads('old'));
    expect(await reopen()).toEqual(['"new"']);
  });
});
