// SPDX-License-Identifier: Apache-2.0

/** A share that a member passes on is taken where the same share, sent here by its author, is taken, and leaves nothing where that is refused. */
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS_CODE, TypedEventBus, contextGraphDataUri, contextGraphMetaUri, contextGraphSharedMemoryMetaUri, encodeWorkspacePublishRequest,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { compactShareStatement, shareStatementText, type ShareStatementTerms } from '../src/share-author-statement.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';
import { workspacePublicQuadsDigest } from '../src/workspace-snapshot-store.js';
import { signedWorkspaceShare } from './_helpers/rootless-workspace.js';

const AUTHOR = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const OTHER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MEMBERS = [AUTHOR.address, OTHER.address];
const CG = `${OTHER.address.toLowerCase()}/stated`;
const DEPLOYMENT = 'evm:31337/0x00000000000000000000000000000000000000c3';
const PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const QUADS: Quad[] = [{ subject: 'urn:report:1', predicate: 'http://schema.org/name', object: '"one"', graph: '' }];

type Options = NonNullable<ConstructorParameters<typeof SharedMemoryHandler>[2]>;

/** What becomes of the share at a node with these settings, sent here by its author and passed on by a member. */
async function bothWays(options: Options, meta: Record<string, unknown> = {}, subGraphName?: string, settings?: Record<string, unknown>) {
  const terms: ShareStatementTerms = {
    contextGraphId: CG, subGraphName, kaUal: `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/1`, assertionVersion: '1',
    publicDigest: workspacePublicQuadsDigest(QUADS), publicTripleCount: 1, privateTripleCount: 0, timestampMs: Date.now() - 1_000,
    publisherPeerId: PEER, shareOperationId: 'op-one', accessPolicy: 'public', allowedPeers: [],
  };
  const statement = compactShareStatement(await AUTHOR.signMessage(shareStatementText(DEPLOYMENT, terms)));
  const message = encodeWorkspacePublishRequest({
    ...terms, assertionVersion: '1', allowedPeers: [], privateMerkleRoot: undefined, manifest: [], agentAddress: AUTHOR.address.toLowerCase(), kaNumber: '1',
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, authorStatement: statement,
    nquads: new TextEncoder().encode(`<urn:report:1> <http://schema.org/name> "one" <${contextGraphDataUri(CG)}> .`),
  });
  const ways = await Promise.all(['live', 'stated'].map(async (way) => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
      deploymentId: () => DEPLOYMENT, publicAccessPolicyOracle: async () => true, localAgentAddresses: () => MEMBERS,
      contextGraphMetaOracle: async () => ({ allowedAgents: MEMBERS, ...meta }), ...options,
    });
    const outcome = way === 'live'
      ? await handler.handle(await signedWorkspaceShare(message, AUTHOR), PEER)
      : await handler.applyStatedShare(terms, statement, QUADS, 'member-peer', settings && (async () => settings));
    const rowsIn = async (graph: string) => {
      const result = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
      return result.type === 'bindings' ? result.bindings.length : -1;
    };
    return { outcome, metaRows: await rowsIn(contextGraphMetaUri(CG)), records: await rowsIn(contextGraphSharedMemoryMetaUri(CG, subGraphName)) };
  }));
  return { live: ways[0]!, stated: ways[1]! };
}

describe('a share on its author\'s statement', () => {
  it.each([undefined, 'reports'])('is taken where the author\'s own message is (sub-graph %s)', async (subGraphName) => {
    const { live, stated } = await bothWays({}, { allowedPeers: [PEER], revokedAgents: [OTHER.address] }, subGraphName);
    expect(live.outcome.applied && stated.outcome.applied).toBe(true);
    expect([stated.metaRows, stated.records]).toEqual([live.metaRows, live.records]);
    expect(stated.records).toBeGreaterThan(0);
  });

  it.each<[string, Options, Record<string, unknown>, string | undefined, RegExp, boolean]>([
    ['the sub-graph\'s name belongs to another graph', { legacyApplyAllowedOracle: async (_graph, name) => name !== 'reports' }, {}, 'reports', /./, false],
    ['the scope takes no shares yet', { legacyApplyAllowedOracle: async () => null }, {}, undefined, /./, true],
    ['the author was removed on this node', {}, { revokedAgents: [AUTHOR.address] }, undefined, /^agent envelope verification failed$/, false],
    ['the graph\'s peer list has not got the publisher', {}, { allowedPeers: ['another-peer'] }, 'reports', /not in allowlist/, false],
  ])('is refused as the author\'s own message is, and writes nothing, when %s', async (_when, options, meta, subGraphName, reason, retryable) => {
    const { live, stated } = await bothWays(options, meta, subGraphName);
    expect(stated).toEqual({ outcome: expect.objectContaining({ applied: false, reason: expect.stringMatching(reason), retryable }), metaRows: 0, records: 0 });
    expect([live.outcome.applied, live.metaRows, live.records]).toEqual([false, 0, 0]);
    expect(stated.outcome).toMatchObject({ reason: (live.outcome as { reason: string }).reason });
  });

  it('goes by the settings that the caller has read, and reads none then', async () => {
    const noneRead = { contextGraphMetaOracle: async () => { throw new Error('settings not read'); } };
    const given = async (settings: Record<string, unknown>) => (await bothWays(noneRead, {}, undefined, { revokedAgents: [], allowedPeers: [], ...settings })).stated;
    expect(await given({ allowedPeers: [PEER] })).toMatchObject({ outcome: { applied: true } });
    expect(await given({ revokedAgents: [AUTHOR.address] })).toMatchObject({ outcome: { applied: false, retryable: false }, records: 0 });
    expect(await given({ allowedPeers: ['another-peer'] })).toMatchObject({ outcome: { applied: false, retryable: false }, records: 0 });
  });

  it('is told apart when it is the change to the catalog that holds the scope', async () => {
    const failing = async (error: Error) => (await bothWays({ contextGraphMetaOracle: async () => { throw error; } })).stated.outcome;
    const held = Object.assign(new Error('held'), { code: RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS_CODE });
    expect(await failing(held)).toMatchObject({ applied: false, retryable: true, fenced: true });
    expect(await failing(new Error('held'))).not.toHaveProperty('fenced');
  });

  it('is put off when the settings of the graph can\'t be read', async () => {
    const { stated } = await bothWays({ contextGraphMetaOracle: async () => { throw new Error('settings not read'); } });
    expect(stated).toMatchObject({ outcome: { applied: false, retryable: true, reason: 'settings not read' }, records: 0 });
  });
});
