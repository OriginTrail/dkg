// SPDX-License-Identifier: Apache-2.0
/**
 * An author shares an asset in a public graph, and the author's list brings a copy of it to a reader's node. Then the
 * author publishes the asset. Until the author's next list is applied, the copy still lies in the reader's shared memory
 * when its node first looks at the published asset. The chain has to confirm that copy, and sometimes gives no answer.
 *
 * Real: both nodes with their stores and their connection, the author's list and what the reader's node writes from it,
 * the publish, the pass and its fetch from the author's node. The chain is in memory. The list is handed over in the
 * process.
 */
import {
  MemoryLayer, assertSignedAuthorCatalogHeadEnvelopeV1, contextGraphSharedMemoryMetaUri, deriveAuthorCatalogScopeFromHeadV1,
  type CatalogSealDeploymentProfileV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1, type MockChainAdapter } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FinalizationHandler } from '../src/finalization-handler.js';
import { graphsHolding, publicGraph, shareText, startFollowing, type RuleNode } from './_helpers/graph-rule-nodes.js';
import { connect, eventually, sharedChain, startNode, stopNodesAfterEach } from './_helpers/listed-member-nodes.js';
import { persistenceOf, receiveList } from './support/listed-copy-nodes.js';

const TEXT = 'the news';

/** One chain for both nodes, on which each of them also sees what the other one publishes. */
function chainWithAssets(): ReturnType<typeof sharedChain> {
  const { first, viewOf } = sharedChain();
  return { first, viewOf(signer) {
    const view = viewOf(signer);
    for (const kept of ['collections', 'batches', 'transactionStates', 'rsKCs', 'events']) Object.assign(view, { [kept]: Reflect.get(first, kept) });
    for (const count of ['nextBlock', 'nextBatchId']) {
      Object.defineProperty(view, count, { get: () => Reflect.get(first, count), set: (next: unknown) => { Reflect.set(first, count, next); } });
    }
    // A node takes an asset only with the hash of a transaction as the chains have it.
    const [next, result] = ['peekTxHash', 'txResult'].map(name => (Reflect.get(view, name) as (...args: unknown[]) => unknown).bind(view));
    const hashOf = (long: string) => ethers.zeroPadValue(ethers.toBeHex(BigInt(long)), 32);
    Object.assign(view, {
      peekTxHash: () => hashOf(next!() as string),
      txResult: (...args: unknown[]) => { const sent = result!(...args) as { hash: string }; return { ...sent, hash: hashOf(sent.hash) }; },
    });
    view.setMockACKSigner(ethers.Wallet.createRandom() as unknown as ethers.Wallet);
    return view;
  } };
}

/** The reader's node applies the author's newest list. */
async function passListOn(author: RuleNode, reader: RuleNode, delivered: () => Parameters<typeof receiveList>[2] | undefined) {
  const announcement = (await eventually(delivered, Boolean))!;
  const head = await persistenceOf(author.agent).controlObjects.getVerifiedObjectByDigest({
    objectDigest: announcement.catalogHeadObjectDigest, verifyIssuerSignature: verifyControlEnvelopeIssuerSignatureV1 });
  assertSignedAuthorCatalogHeadEnvelopeV1(head!.envelope);
  const scope = deriveAuthorCatalogScopeFromHeadV1(head!.envelope.payload);
  const deployment = await (author.agent as unknown as { resolveRfc64AutoPublishDeploymentProfileV1(network: string): Promise<CatalogSealDeploymentProfileV1> })
    .resolveRfc64AutoPublishDeploymentProfileV1(scope.networkId);
  await expect(receiveList(author.agent, reader.agent, announcement, scope, deployment)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 1 });
}

describe('a newly published asset whose listed copy still lies in shared memory', () => {
  stopNodesAfterEach();

  let reader: RuleNode;
  let graph: string;
  let ual: string;
  /** The exchanges in which the reader's node asked a peer for assets, and how each one ended. */
  let fetched: { uals: readonly string[]; ended: string }[];

  beforeEach(async () => {
    const chain = chainWithAssets();
    const author = await startNode('author', chain, { nodeRole: 'core' });
    // Only the pass that a test starts looks at the graph.
    reader = await startNode('reader', chain, { beforeStart: (agent) => { vi.spyOn(agent, 'runVmReconcileSweep').mockResolvedValue(); } });
    graph = `${author.address.toLowerCase()}/news`;
    const onChainId = await publicGraph(author, graph);

    const deliver = vi.spyOn(author.agent, 'deliverRfc64CatalogHeadV1');
    await shareText(author.agent, graph, 'news', TEXT);
    // Before the nodes meet: the reader's own exchange of lists checks each one with a JSON-RPC endpoint, which there is none of.
    await passListOn(author, reader, () => deliver.mock.calls.at(-1)?.[0].announcement);
    await connect(reader.agent, author.agent);
    await startFollowing(reader, author, graph, onChainId);
    const published = await author.agent.publishFromFinalizedAssertion(graph, 'news');
    expect(published.status).toBe('confirmed');
    ({ ual } = published);

    fetched = [];
    const ask = reader.agent.syncExactKnowledgeAssetsFromPeerDetailed.bind(reader.agent);
    vi.spyOn(reader.agent, 'syncExactKnowledgeAssetsFromPeerDetailed').mockImplementation(async (...args) => {
      const answer = await ask(...args);
      fetched.push({ uals: args[2], ended: answer.disposition });
      return answer;
    });
    expect(await layers()).toEqual([MemoryLayer.SharedWorkingMemory]);
    // The list writes the content and no record of a share.
    const records = await reader.agent.store.query(
      `ASK { GRAPH <${contextGraphSharedMemoryMetaUri(graph)}> { ?share <http://dkg.io/ontology/shareOperationId> ?id } }`);
    expect(records).toEqual({ type: 'boolean', value: false });
  }, 60_000);

  /** Where the reader's node has the text. */
  const layers = async () => (await graphsHolding(reader.agent, graph, TEXT)).map(name => (
    name.includes('/_verifiable_memory/') ? MemoryLayer.VerifiableMemory : name.includes('/_shared_memory/') ? MemoryLayer.SharedWorkingMemory : name));

  /** Whenever the pass looks at the asset's copy, the chain does not say whether the graph is public and active. */
  function chainGivesNoAnswerAboutTheCopy() {
    let silent = false;
    const chain = Reflect.get(reader.agent, 'chain') as MockChainAdapter;
    for (const read of ['isContextGraphActiveOnChain', 'getContextGraphAccessPolicy'] as const) {
      const answer = chain[read].bind(chain) as (...args: unknown[]) => Promise<never>;
      vi.spyOn(chain, read).mockImplementation(async (...args: unknown[]) => {
        if (silent) throw new Error('no endpoint answers');
        return answer(...args);
      });
    }
    const handler = (reader.agent as unknown as { getOrCreateFinalizationHandler(): FinalizationHandler }).getOrCreateFinalizationHandler();
    const look = handler.handleChainReconciledKC.bind(handler);
    return vi.spyOn(handler, 'handleChainReconciledKC').mockImplementation(async (...args) => {
      silent = true;
      try { return await look(...args); } finally { silent = false; }
    });
  }

  it('comes from a peer in the same pass when the chain gives no answer about the copy', async () => {
    const looks = chainGivesNoAnswerAboutTheCopy();

    const pass = await reader.agent.runVmReconcileForCg(graph);

    expect(looks).toHaveBeenCalled();
    expect({ fetched, open: pass.unresolvedOrdinals, layers: await layers() }).toEqual({
      fetched: [{ uals: [ual], ended: 'found' }], open: 0, layers: [MemoryLayer.VerifiableMemory],
    });
  }, 60_000);

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('is stored from the copy, without a peer, when the chain confirms it %i', async (round) => {
    console.log(`TRACE round ${round} begins ${Date.now()}`);
    const handlerStore = Reflect.get((reader.agent as unknown as { getOrCreateFinalizationHandler(): object }).getOrCreateFinalizationHandler(), 'store') as typeof reader.agent.store;
    const stores = new Set([reader.agent.store, handlerStore]);
    console.log(`TRACE stores ${stores.size} ${[...stores].map(store => store.constructor.name).join(' ')}`);
    let told = 0;
    for (const store of stores) {
      const ask = store.query.bind(store) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(store, 'query').mockImplementation((async (...args: unknown[]) => {
        const at = performance.now(), n = ++told;
        const say = (text: string) => { if (n <= 60) console.log(`TRACE ask ${n} ${(performance.now() - at).toFixed(0)} ms ${(args[1] as { source?: string } | undefined)?.source ?? '-'} ${text} ${String(args[0]).replace(/\s+/g, ' ').slice(0, 900)}`); };
        try { const answer = await ask(...args); say(JSON.stringify(answer).slice(0, 260)); return answer; } catch (error) { say(`FAILED ${String(error).slice(0, 200)}`); throw error; }
      }) as never);
    }
    const pass = await reader.agent.runVmReconcileForCg(graph);

    const found = { fetched, open: pass.unresolvedOrdinals, layers: await layers() };
    console.log(`TRACE round ${round} ends ${Date.now()} ${JSON.stringify(found)} ${JSON.stringify(pass)}`);
    expect(found).toEqual({ fetched: [], open: 0, layers: [MemoryLayer.VerifiableMemory] });
  }, 60_000);
});
