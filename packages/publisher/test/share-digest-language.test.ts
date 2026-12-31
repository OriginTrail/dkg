// SPDX-License-Identifier: Apache-2.0

/**
 * The digest of a share is over its rows in a sorted order. Up to 10.2.8 that
 * was the order of the system language, so nodes with different languages gave
 * one share different digests. Every node now sorts like American English, and
 * a node with another language still takes the digests it stored before.
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, createGraphKnowledgeAssetScope, decodeStorageACK, encodePublishIntent,
  encodeWorkspacePublishRequest, isStorageACKDecline, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { digestInOrderOf, environmentWithLanguage, languageDependentRows, useSystemLanguage } from '../../../scripts/testing/system-language.js';
import { computeFlatKCMerkleLeafCountV10, computeFlatKCRootV10 } from '../src/merkle.js';
import { StorageACKHandler } from '../src/storage-ack-handler.js';
import { storageAckOperationId } from '../src/storage-ack-ledger.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';
import { workspaceKnowledgeAssetHeadSubject } from '../src/workspace-metadata-subjects.js';
import { selectEquivalentWorkspaceOperation } from '../src/workspace-operation-equivalence.js';
import {
  resolveKnowledgeAssetOperationPublicQuads, resolveKnowledgeAssetWorkspaceHead, resolveKnowledgeAssetWorkspaceHeadPublicQuads,
  resolveLiftWorkspaceSlice, storeKnowledgeAssetOperationPublicQuads,
} from '../src/workspace-resolution.js';
import { workspacePublicQuadsDigest } from '../src/workspace-snapshot-store.js';
import { AUTHOR, CONTEXT_GRAPH_ID, PEER, ROWS, UAL, asStoredEarlier, nodeWithShare } from './_helpers/earlier-share.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EVERYWHERE = digestInOrderOf('en-US', ROWS);
const DANISH = digestInOrderOf('da-DK', ROWS);
const SHARE_ID = 'http://dkg.io/ontology/shareOperationId';

function nodeUnder(lang: string, ...args: string[]): Record<string, unknown> {
  const child = spawnSync(process.execPath, ['--import', 'tsx', join(HERE, '_helpers/share-language-child.ts'), ...args], {
    cwd: resolve(HERE, '..'), env: environmentWithLanguage(lang), encoding: 'utf8', timeout: 90_000,
  });
  if (child.status !== 0) throw new Error(`${lang} ${args.join(' ')}: ${child.stderr || child.error?.message}`);
  return JSON.parse(child.stdout.trim().split('\n').at(-1)!) as Record<string, unknown>;
}
const newFolder = () => mkdtemp(join(tmpdir(), 'dkg-share-language-'));

describe('nodes started under different system languages', () => {
  it('give one share the same digest and the same file, and take each other\'s', async () => {
    const files: string[] = [];
    for (const [lang, language] of [['C', 'en-US'], ['en_US.UTF-8', 'en-US'], ['hr_HR.UTF-8', 'hr-HR'], ['da_DK.UTF-8', 'da-DK']] as const) {
      const folder = await newFolder();
      expect(nodeUnder(lang, 'share', folder), lang).toEqual({ language, digest: EVERYWHERE });
      expect((await readdir(folder, { recursive: true })).filter((file) => file.endsWith('.nq'))).toHaveLength(1);
      files.push(folder);
    }
    expect(nodeUnder('C', 'read', files[3]!, EVERYWHERE)).toMatchObject({ valid: true });
    expect(nodeUnder('da_DK.UTF-8', 'read', files[0]!, EVERYWHERE)).toMatchObject({ valid: true });
  }, 240_000);

  it('read and publish what they shared before the update, under the digest it had', async () => {
    const folder = await newFolder();
    expect(nodeUnder('da_DK.UTF-8', 'earlier', folder))
      .toEqual({ language: 'da-DK', digest: DANISH, read: ROWS.length, queued: DANISH });
    // The next start still takes the file for one of its own; a node with another language cannot.
    expect(nodeUnder('da_DK.UTF-8', 'read', folder, DANISH)).toMatchObject({ valid: true });
    expect(nodeUnder('C', 'read', folder, DANISH)).toMatchObject({ valid: false });
  }, 240_000);
});

describe('a node with another system language', () => {
  let system: ReturnType<typeof useSystemLanguage> | undefined;
  afterEach(() => { system?.end(); system = undefined; });

  type Node = Awaited<ReturnType<typeof nodeWithShare>>;
  /** A node in Denmark that shared `ROWS` before the update and has a publish of them in its queue. */
  const danishNodeWithEarlierShare = async (): Promise<Node> => {
    system = useSystemLanguage('da-DK');
    const node = await nodeWithShare();
    await node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1(node.share);
    expect(await asStoredEarlier(node, 'da-DK')).toBe(DANISH);
    return node;
  };
  const scopeOf = ({ store, graphManager, publicSnapshotStore }: Node) => ({ store, graphManager, contextGraphId: CONTEXT_GRAPH_ID, publicSnapshotStore });
  const headOf = (node: Node) => resolveKnowledgeAssetWorkspaceHead({ ...scopeOf(node), kaUal: UAL });

  it('sorts in its own order only where a stored digest is not the one of the content', () => {
    const quads = languageDependentRows('urn:asset:sorts');
    const [today, earlier] = [digestInOrderOf('en-US', quads), digestInOrderOf('da-DK', quads)];
    system = useSystemLanguage('da-DK');
    expect(workspacePublicQuadsDigest(quads)).toBe(today);
    expect(workspacePublicQuadsDigest(quads, today)).toBe(today);
    expect(system.unnamed()).toBe(0);
    expect(workspacePublicQuadsDigest(quads, earlier)).toBe(earlier);
    expect(system.unnamed()).toBeGreaterThan(0);
    expect(workspacePublicQuadsDigest(quads.slice(1), earlier)).toBe(digestInOrderOf('en-US', quads.slice(1)));
    system.end();
    // A node that always sorted like this has no earlier order to try, nor has one with an empty `LANG`.
    system = useSystemLanguage('en-US');
    expect(workspacePublicQuadsDigest(quads, earlier)).toBe(today);
    const empty = vi.spyOn(Intl, 'Collator').mockImplementation(function collator() { return { resolvedOptions: () => ({ locale: 'und' }) }; } as never);
    try { expect(workspacePublicQuadsDigest(quads, earlier)).toBe(today); } finally { empty.mockRestore(); }
    expect(system.unnamed()).toBe(0);
  });

  it('publishes an earlier share from its queue, and not when its content is another one', async () => {
    const node = await danishNodeWithEarlierShare();
    expect(await node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({ ...node.share, reuseExistingOperation: true }))
      .toMatchObject({ shareOperationId: 'queued-share', publicQuadsDigest: DANISH, tripleCount: ROWS.length });
    const changed = ROWS.map((row, index) => (index === 0 ? { ...row, object: '"changed"' } : row));
    await expect(node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({ ...node.share, quads: changed, reuseExistingOperation: true }))
      .rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
  });

  it('keeps the head on an earlier share when a direct update brings the same content, and gives the update its digest', async () => {
    const node = await danishNodeWithEarlierShare();
    const staged = await node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({ ...node.share, shareOperationId: 'direct-update' });
    expect(staged.publicQuadsDigest).toBe(DANISH);
    expect(await headOf(node)).toMatchObject({ shareOperationIds: ['queued-share'], publicQuadsDigest: DANISH });
    await expect(resolveKnowledgeAssetOperationPublicQuads({
      ...scopeOf(node), kaUal: UAL, assertionVersion: '1', shareOperationId: 'direct-update',
    })).resolves.toMatchObject({ publicQuadsDigest: DANISH });
  });

  const publishIntent = (quads: readonly Quad[]) => {
    const graph = knowledgeAssetLayerGraphUri(CONTEXT_GRAPH_ID, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(UAL, 1));
    const stagingQuads = new TextEncoder().encode(quads.map((row) => `<${row.subject}> <${row.predicate}> ${row.object} <${graph}> .`).join('\n'));
    return encodePublishIntent({
      merkleRoot: computeFlatKCRootV10([...quads], []), contextGraphId: '42', swmGraphId: CONTEXT_GRAPH_ID, publisherPeerId: PEER,
      publicByteSize: stagingQuads.length, isPrivate: false, kaCount: 1, rootEntities: [],
      merkleLeafCount: computeFlatKCMerkleLeafCountV10([...quads], []), stagingQuads,
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: UAL, assertionVersion: '1',
      publicTripleCount: quads.length, privateTripleCount: 0, accessPolicy: 'allowList', allowedPeers: ['peer-a'],
    });
  };

  it.each([false, true])('confirms its own queued publish of an earlier share (the head names the confirmed copy as well: %s)', async (both) => {
    const node = await danishNodeWithEarlierShare();
    const copy = storageAckOperationId(UAL, 1, computeFlatKCRootV10([...ROWS], []));
    if (both) {
      await storeKnowledgeAssetOperationPublicQuads({ ...node.share, ...scopeOf(node), shareOperationId: copy });
      await asStoredEarlier(node, 'da-DK');
      await node.store.insert([{ subject: workspaceKnowledgeAssetHeadSubject(UAL), predicate: SHARE_ID, object: `"${copy}"`, graph: node.metaGraph }]);
    }
    const handler = new StorageACKHandler(node.store, {
      nodeRole: 'core', nodeIdentityId: 17n, signerWallet: ethers.Wallet.createRandom(), chainId: 31337n,
      contextGraphSharedMemoryUri: (id: string) => `did:dkg:context-graph:${id}/_shared_memory`,
      kav10Address: '0x000000000000000000000000000000000000c10a',
      workspaceWriteLocks: node.publisher.writeLocks, ensureVmPromotion: async () => ({ ok: true }),
    } as never, new TypedEventBus());

    const ack = decodeStorageACK(await handler.localHandler(publishIntent(ROWS), { toString: () => PEER }, undefined, {
      shareOperationId: 'queued-share', publisherPeerId: PEER, kaUal: UAL, assertionVersion: '1', accessPolicy: 'allowList', allowedPeers: ['peer-a'],
    }));

    expect(isStorageACKDecline(ack)).toBe(false);
    const head = await headOf(node);
    expect(head?.publicQuadsDigest).toBe(DANISH);
    expect([...head!.shareOperationIds].sort()).toEqual(both ? [copy, 'queued-share'].sort() : ['queued-share']);
  });

  it('takes an earlier share again when its author sends it once more', async () => {
    system = useSystemLanguage('da-DK');
    const node = await nodeWithShare();
    const handler = new SharedMemoryHandler(node.store, new TypedEventBus(), { publicSnapshotStore: node.publicSnapshotStore } as never);
    const request = encodeWorkspacePublishRequest({
      contextGraphId: CONTEXT_GRAPH_ID, manifest: [], publisherPeerId: PEER, shareOperationId: 'sent-twice', timestampMs: 1_796_000_000_000,
      nquads: new TextEncoder().encode(ROWS.map((row) => `<${row.subject}> <${row.predicate}> ${row.object} <did:dkg:context-graph:${CONTEXT_GRAPH_ID}> .`).join('\n')),
      agentAddress: AUTHOR, kaNumber: '7', contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: UAL, assertionVersion: '1',
      publicTripleCount: ROWS.length, privateTripleCount: 0,
    });
    expect(await handler.handle(request, PEER)).toMatchObject({ applied: true });
    await asStoredEarlier(node, 'da-DK');
    expect(await handler.handle(request, PEER)).toMatchObject({ applied: true });
    const head = await headOf(node);
    expect(head).toMatchObject({ shareOperationIds: ['sent-twice'], publicQuadsDigest: DANISH });
    expect((await resolveKnowledgeAssetWorkspaceHeadPublicQuads({ ...scopeOf(node), head: head! })).quads).toHaveLength(ROWS.length);
  });

  it('publishes single entities that were shared earlier', async () => {
    system = useSystemLanguage('da-DK');
    const node = await nodeWithShare();
    const { shareOperationId } = await node.publisher.share(CONTEXT_GRAPH_ID, [...ROWS], { publisherPeerId: PEER });
    await asStoredEarlier(node, 'da-DK');
    const resolved = await resolveLiftWorkspaceSlice({
      ...scopeOf(node),
      request: {
        swmId: 'swm-main', shareOperationId, roots: [ROWS[0]!.subject], contextGraphId: CONTEXT_GRAPH_ID, namespace: 'languages',
        scope: 'names', transitionType: 'CREATE', authority: { type: 'owner', proofRef: 'proof:owner:1' },
      },
    });
    expect(resolved.quads).toHaveLength(ROWS.length);
  });

  it('names the same one of two equal operations as every other node', () => {
    const served = (language: string) => {
      system = useSystemLanguage(language);
      const candidates = ['op-aa', 'op-b'].map((shareOperationId) => ({ semantics: {}, provenance: { shareOperationId, publishedAtMs: 1 } }));
      const [first] = selectEquivalentWorkspaceOperation(candidates as never, () => 'same');
      system.end();
      return (first as unknown as (typeof candidates)[number]).provenance.shareOperationId;
    };
    expect(served('da-DK')).toBe(served('en-US'));
  });
});
