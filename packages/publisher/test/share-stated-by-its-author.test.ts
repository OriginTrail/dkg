// SPDX-License-Identifier: Apache-2.0

/**
 * A node with several agents signs the envelopes of all shares with one of them. A share whose author states it counts
 * as signed by its author all the same; the record keeps naming the agent that signed the envelope.
 */
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, TypedEventBus, contextGraphSharedMemoryMetaUri, encodeWorkspacePublishRequest } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { compactShareStatement, shareStatementText, workspacePublicQuadsDigest, type ShareStatementTerms } from '../src/index.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';
import { rootlessSharedMemoryGraphFromWire, signedWorkspaceShare } from './_helpers/rootless-workspace.js';

const CG = 'open-graph';
const SUB = 'reports';
const DEPLOYMENT = 'evm:31337/0x00000000000000000000000000000000000000c3';
const PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const SECOND_PEER = '12D3KooWTheSecondNodeOfTheAuthor';
const AUTHOR = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const OTHER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const UAL = `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/7`;
const START = Date.parse('2026-12-01T00:00:00.000Z');
const CONFLICT = { applied: false, retryable: false, reason: expect.stringContaining('CONFLICTING_KA_ASSERTION_VERSION') };
const MISMATCH = { applied: false, reason: expect.stringContaining('KA_PUBLISHER_MISMATCH') };

interface Share { at?: number; version?: string; peer?: string; subGraphName?: string; signer?: ethers.Wallet; stated?: boolean | Partial<ShareStatementTerms>; object?: string }

/** A share of the author's asset. Unless told otherwise, another agent signs its envelope, and the author states it. */
async function share(text: string, options: Share = {}): Promise<{ wire: Uint8Array; peer: string; graph: string }> {
  const { at = 0, version = '1', peer = PEER, subGraphName, signer = OTHER, stated = true, object = `"${text}"` } = options;
  const quad = { subject: 'urn:report:1', predicate: 'http://schema.org/name', object, graph: '' };
  const terms: ShareStatementTerms = {
    contextGraphId: CG, subGraphName, kaUal: UAL, assertionVersion: version, publicDigest: workspacePublicQuadsDigest([quad]), publicTripleCount: 1,
    privateTripleCount: 0, timestampMs: START + at * 1_000, publisherPeerId: peer, shareOperationId: `op-${text}-${peer.slice(-6)}`, accessPolicy: 'public', allowedPeers: [],
  };
  const message = encodeWorkspacePublishRequest({
    contextGraphId: CG, manifest: [], nquads: new TextEncoder().encode(`<${quad.subject}> <${quad.predicate}> ${object} <did:dkg:context-graph:${CG}> .`),
    publisherPeerId: peer, shareOperationId: terms.shareOperationId, timestampMs: terms.timestampMs, ...(subGraphName ? { subGraphName } : {}),
    agentAddress: AUTHOR.address.toLowerCase(), kaNumber: '7', contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: UAL, assertionVersion: version,
    publicTripleCount: 1, privateTripleCount: 0, accessPolicy: 'public', allowedPeers: [],
    ...(stated ? { authorStatement: compactShareStatement(await AUTHOR.signMessage(shareStatementText(DEPLOYMENT, { ...terms, ...(stated === true ? {} : stated) }))) } : {}),
  });
  return { wire: await signedWorkspaceShare(message, signer), peer, graph: rootlessSharedMemoryGraphFromWire(message) };
}

function receiver({ deploymentId = DEPLOYMENT, members }: { deploymentId?: string | null; members?: string[] } = {}) {
  const store = new OxigraphStore();
  const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
    ...(deploymentId === null ? {} : { deploymentId: () => deploymentId }),
    ...(members ? { contextGraphMetaOracle: async () => ({ allowedAgents: members }), localAgentAddresses: () => members, publicAccessPolicyOracle: async () => true } : {}),
  });
  const rows = async (query: string) => {
    const result = await store.query(query);
    return result.type === 'bindings' ? result.bindings.map((row) => String(row['o'])) : [];
  };
  return {
    take: async (sent: Awaited<ReturnType<typeof share>>) => handler.handle(sent.wire, sent.peer),
    shown: async (sent: Awaited<ReturnType<typeof share>>) => rows(`SELECT ?o WHERE { GRAPH <${sent.graph}> { ?s ?p ?o } }`),
    recorded: async (predicate: string, subGraphName?: string) => rows(`SELECT ?o WHERE { GRAPH <${contextGraphSharedMemoryMetaUri(CG, subGraphName)}> { ?s <${predicate}> ?o } }`),
  };
}

const PROV_AUTHOR = 'http://www.w3.org/ns/prov#wasAttributedTo';
const PROOF = 'http://dkg.io/ontology/authorProof';

describe('a share in another agent\'s envelope that its author states', () => {
  it.each<[string, string | undefined, string[] | undefined]>([
    ['the root of a graph', undefined, undefined],
    ['a sub-graph', SUB, undefined],
    ['a graph with a member list', undefined, [OTHER.address]],
  ])('is recorded under the agent of the envelope in %s', async (_where, subGraphName, members) => {
    const node = receiver({ members });
    expect(await node.take(await share('one', { subGraphName }))).toMatchObject({ applied: true });
    expect(await node.recorded(PROV_AUTHOR, subGraphName)).toEqual([`did:dkg:agent:${OTHER.address.toLowerCase()}`]);
    expect(await node.recorded(PROOF, subGraphName)).toEqual(['"signed"']);
  });

  it('counts as the author\'s, whatever spelling the message has of a value that a store returns in another one', async () => {
    const node = receiver();
    const quad = { subject: 'urn:report:1', predicate: 'http://schema.org/name', object: '"one"', graph: '' };
    expect(await node.take(await share('one', { object: '"one"^^<http://www.w3.org/2001/XMLSchema#string>', stated: { publicDigest: workspacePublicQuadsDigest([quad]) } })))
      .toMatchObject({ applied: true });
    expect(await node.recorded(PROOF)).toEqual(['"signed"']);
  });

  it('goes on with the next version of an asset that the author\'s other node shared; without a statement it does not', async () => {
    const node = receiver();
    await node.take(await share('one', { peer: SECOND_PEER }));
    expect(await node.take(await share('two', { version: '2', at: 10, stated: false }))).toMatchObject(MISMATCH);
    expect(await node.take(await share('two', { version: '2', at: 10 }))).toMatchObject({ applied: true });
  });

  it('follows an earlier one of the same version from the author\'s other node, and a later one stays', async () => {
    const [earlier, later] = [await share('one', { peer: SECOND_PEER }), await share('two', { at: 10 })];
    for (const order of [[earlier, later], [later, earlier]]) {
      const node = receiver();
      expect(await node.take(order[0]!)).toMatchObject({ applied: true });
      expect(await node.take(order[1]!)).toMatchObject(order[1] === later ? { applied: true } : CONFLICT);
      expect(await node.shown(later)).toEqual(['"two"']);
    }
    const node = receiver();
    await node.take(earlier);
    expect(await node.take(await share('two', { at: 10, stated: false }))).toMatchObject(CONFLICT);
  });

  it('keeps its place when the author\'s other node shares the same content earlier, and gives it to a later one', async () => {
    for (const signer of [AUTHOR, OTHER]) {
      const node = receiver();
      const [mine, before, after] = [
        await share('same', { at: 10 }), await share('same', { peer: SECOND_PEER, signer }), await share('same', { at: 20, peer: SECOND_PEER, signer }),
      ];
      expect(await node.take(mine)).toMatchObject({ applied: true });
      expect(await node.take(before)).toMatchObject(CONFLICT);
      // The same share again changes nothing about that.
      expect(await node.take(mine)).toMatchObject({ applied: true });
      expect(await node.recorded(PROOF)).toEqual(['"signed"']);
      expect(await node.take(before)).toMatchObject(CONFLICT);
      expect(await node.take(after)).toMatchObject({ applied: true });
    }
  });

  it.each<[string, Partial<ShareStatementTerms>]>([
    ['another time', { timestampMs: START + 1 }],
    ['another publisher', { publisherPeerId: SECOND_PEER }],
    ['another operation', { shareOperationId: 'op-other' }],
    ['other content', { publicDigest: `sha256:${'ab'.repeat(32)}` }],
    ['other access settings', { accessPolicy: 'ownerOnly' }],
  ])('is taken like one without a statement when the statement is about %s', async (_what, stated) => {
    const node = receiver();
    await node.take(await share('one', { peer: SECOND_PEER }));
    expect(await node.take(await share('two', { version: '2', at: 10, stated }))).toMatchObject(MISMATCH);
    // Where a share needs no proof of its author it is stored as before.
    const fresh = receiver();
    expect(await fresh.take(await share('two', { version: '2', at: 10, stated }))).toMatchObject({ applied: true });
    expect(await fresh.recorded(PROOF)).toEqual([]);
  });

  it('is taken like one without a statement on another deployment, or without a chain', async () => {
    for (const deploymentId of [`${DEPLOYMENT}0`, null]) {
      const node = receiver({ deploymentId });
      expect(await node.take(await share('one'))).toMatchObject({ applied: true });
      expect(await node.recorded(PROOF)).toEqual([]);
      expect(await node.take(await share('two', { subGraphName: SUB }))).toMatchObject({ applied: false, reason: 'agent envelope verification failed' });
    }
  });
});
