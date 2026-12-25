// SPDX-License-Identifier: Apache-2.0

/**
 * The public definition of a registered public Context Graph whose id is a
 * plain name, without the owner's wallet address in front (extends #3264).
 *
 * No peer's declaration of such a graph can be checked, since the id names no
 * owner to compare its curator with. The metadata bootstrap used to stop
 * there: the subscriber never held the definition and its writes were refused
 * as writes to an unknown graph. The definition now comes from the chain
 * registration, and from nowhere else.
 *
 * The agent is a real one, created and never started, over the mock chain, so
 * the chain proof, the repair and the write probe are the ones a node runs.
 */
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  DKG_ONTOLOGY,
} from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DKGAgent } from '../src/index.js';
import { holdsAuthoritativePublicDefinitionV1 } from '../src/context-graph-meta-confirmation.js';
import { isPublicMetaDurabilityPending } from '../src/context-graph-public-meta-repair.js';

const NAME = 'city-bike-stations';
const NAME_HASH = ethers.keccak256(ethers.toUtf8Bytes(NAME)).toLowerCase();
const ON_CHAIN_ID = '41';
const FINALIZED_PUBLIC_POLICY = { policy: { accessPolicy: 0, source: { kind: 'finalized-chain' } } };

let agent: DKGAgent | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  if (agent) await agent.stop().catch(() => undefined);
  agent = null;
});

interface SubscriberOptions {
  /** The graph's access policy on chain; default public. */
  readonly accessPolicy?: 0 | 1;
  /** The id this node subscribes; default the plain name. */
  readonly subscribeAs?: string;
  /** The RFC-64 policy this node accepted; default none yet. */
  readonly accepted?: unknown;
  /** What happened on this node before the subscribe. */
  readonly before?: (node: DKGAgent & Record<string, any>) => unknown;
}

/** A node that just subscribed the graph over the API; a connected peer offers a declaration. */
async function subscriber(options: SubscriberOptions = {}) {
  const chain = new MockChainAdapter('mock:31337', undefined, { initialContextGraphId: BigInt(ON_CHAIN_ID) });
  await chain.createOnChainContextGraph({
    accessPolicy: options.accessPolicy ?? 0,
    publishPolicy: 1,
    nameHash: NAME_HASH,
  } as never);
  agent = await DKGAgent.create({ name: 'PlainNameSubscriber', chainAdapter: chain });
  const node = agent as DKGAgent & Record<string, any>;
  node.node = { peerId: '12D3KooWPlainNameSubscriberTestPeer', libp2p: { getPeers: () => [], getConnections: () => [] } };
  node.gossip = {
    subscribe: () => undefined,
    unsubscribe: () => undefined,
    onMessage: () => undefined,
    offMessage: () => undefined,
    publish: async () => undefined,
    subscribedTopics: [],
  };
  const id = options.subscribeAs ?? NAME;
  await node.registerAgent('member');
  await options.before?.(node);
  if (id === NAME_HASH) node.stageOnChainContextGraphBindingFromNameHash(NAME_HASH, ON_CHAIN_ID);
  node.subscribeToContextGraph(id, { onChainId: ON_CHAIN_ID });
  vi.spyOn(node, 'readAcceptedRfc64CatalogAccessSnapshotV1').mockReturnValue(options.accepted ?? null);
  const askedPeers = vi.spyOn(node, 'resolveRfc64UnregisteredAuthoritySeedPeersV1')
    .mockReturnValue(['12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M']);
  const fetched = vi.spyOn(node, 'fetchSyncPages');
  // The bootstrap's one way to the chain. The proof itself is also read by the
  // subscription's own checks in the background, so it cannot be counted.
  const chainInstall = vi.spyOn(node, 'installChainAttestedRfc64PublicDefinitionV1' as never);
  return {
    node,
    chainInstall,
    /** The catch-up job's call: with what the subscribe read from the chain. */
    subscribeProved: (signal?: AbortSignal) => node.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1(
      id, signal, { contextGraphId: id, onChainId: ON_CHAIN_ID },
    ),
    /** The activation's call: no proof, only the policy the node accepted. */
    activated: () => node.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1(id),
    expectNoPeerAsked: () => {
      expect(askedPeers).not.toHaveBeenCalled();
      expect(fetched).not.toHaveBeenCalled();
    },
    rows: async (): Promise<Array<{ p: string; o: string }>> => {
      const result = await node.store.query(`SELECT ?p ?o WHERE {
        GRAPH <${contextGraphMetaGraphUri(id)}> { <${contextGraphDataGraphUri(id)}> ?p ?o }
      }`);
      if (result.type !== 'bindings') throw new Error('expected _meta bindings');
      return result.bindings.map((row: Record<string, string>) => ({ p: row['p']!, o: row['o']! }));
    },
  };
}

function definition(accessPolicy: 'public' | 'private') {
  const base = { subject: contextGraphDataGraphUri(NAME), graph: contextGraphMetaGraphUri(NAME) };
  return [
    { ...base, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH },
    { ...base, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: `"${accessPolicy}"` },
  ];
}

const CANONICAL_ROWS = [
  { p: DKG_ONTOLOGY.RDF_TYPE, o: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH },
  { p: DKG_ONTOLOGY.DKG_ACCESS_POLICY, o: '"public"' },
];

describe('RFC-64 metadata bootstrap of a registered public graph with a plain name', () => {
  it('installs the definition from the chain, and the graph can then be written to', async () => {
    const subject = await subscriber();
    // What a write saw until now: the graph is subscribed, but unknown.
    await expect(subject.node.probeContextGraphWritePreflight(NAME)).resolves
      .toMatchObject({ exists: false, declarationFound: false });

    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');

    expect(subject.chainInstall).toHaveBeenCalledOnce();
    subject.expectNoPeerAsked();
    // Exactly the public definition: no curator and no chain claims.
    const rows = await subject.rows();
    expect(rows).toEqual(expect.arrayContaining(CANONICAL_ROWS));
    expect(rows).toHaveLength(2);
    await expect(holdsAuthoritativePublicDefinitionV1(subject.node.store, NAME)).resolves.toBe(true);
    const callerAgentAddress = ethers.getAddress(`0x${'a1'.repeat(20)}`);
    await expect(subject.node.probeContextGraphWritePreflight(NAME, { callerAgentAddress })).resolves
      .toMatchObject({ exists: true, declarationFound: true, accessPolicy: 'public', callerAuthorized: true });
    // A second pass finds it held and reads nothing.
    await expect(subject.subscribeProved()).resolves.toBe('already-confirmed');
    expect(subject.chainInstall).toHaveBeenCalledOnce();
  });

  it('installs it from a policy accepted from finalized chain state too', async () => {
    const subject = await subscriber({ accepted: FINALIZED_PUBLIC_POLICY });

    await expect(subject.activated()).resolves.toBe('chain-attested');

    subject.expectNoPeerAsked();
    expect(await subject.rows()).toHaveLength(2);
  });

  it('reads no chain without a proof and without an accepted policy', async () => {
    const subject = await subscriber();

    await expect(subject.activated()).resolves.toBe('no-accepted-public-policy');

    expect(subject.chainInstall).not.toHaveBeenCalled();
    subject.expectNoPeerAsked();
    expect(await subject.rows()).toEqual([]);
  });

  it('answers not-found and writes nothing while the chain does not attest it, then installs it', async () => {
    const subject = await subscriber();
    const chain = vi.spyOn(subject.node, 'resolveActivePublicContextGraphChainProof')
      .mockResolvedValue({ state: 'unknown', reason: 'unprovable' });

    // The catch-up job asks once more at its end after a not-found.
    await expect(subject.subscribeProved()).resolves.toBe('not-found');
    subject.expectNoPeerAsked();
    expect(await subject.rows()).toEqual([]);

    chain.mockRestore();
    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');
    expect(await subject.rows()).toHaveLength(2);
  });

  it('installs nothing for a graph that is private on chain', async () => {
    const subject = await subscriber({ accessPolicy: 1 });

    await expect(subject.subscribeProved()).resolves.toBe('not-found');

    expect(subject.chainInstall).toHaveBeenCalledOnce();
    expect(await subject.rows()).toEqual([]);
  });

  it('declines on an accepted private policy, whatever the subscribe read', async () => {
    const subject = await subscriber({
      accepted: { policy: { accessPolicy: 1, source: { kind: 'finalized-chain' } } },
    });

    await expect(subject.subscribeProved()).resolves.toBe('no-accepted-public-policy');

    expect(subject.chainInstall).not.toHaveBeenCalled();
    expect(await subject.rows()).toEqual([]);
  });

  it('never overwrites a private policy held locally', async () => {
    const subject = await subscriber();
    await subject.node.store.insert(definition('private'));

    await expect(subject.subscribeProved()).resolves.toBe('not-found');

    const rows = await subject.rows();
    expect(rows).toContainEqual({ p: DKG_ONTOLOGY.DKG_ACCESS_POLICY, o: '"private"' });
    expect(rows).toHaveLength(2);
    await expect(subject.node.probeContextGraphWritePreflight(NAME)).resolves
      .toMatchObject({ accessPolicy: 'private' });
  });

  it('picks none of several registrations that carry the same name', async () => {
    const subject = await subscriber();
    // As the finalized index answers for a name two registrations carry, before
    // this node is bound to either of them.
    subject.node.subscribedContextGraphs.get(NAME).onChainId = undefined;
    const ambiguous = vi.fn(async () => {
      throw new Error(`Context Graph name hash ${NAME_HASH} is ambiguous across 2 finalized Context Graphs`);
    });
    subject.node.chain.contextGraphAuthorityIndexRevisionReader = {
      resolveFinalizedContextGraphIdByNameHash: ambiguous,
      resolveFinalizedContextGraphIdsByNameHashes: ambiguous,
      resolveFinalizedContextGraphAuthoritySnapshotByNameHash: ambiguous,
      resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: ambiguous,
      readContextGraphAuthorityIndexRevisions: async () => new Map(),
      whenIdle: async () => undefined,
    };

    await expect(subject.subscribeProved()).resolves.toBe('not-found');

    expect(ambiguous).toHaveBeenCalled();
    expect(await subject.rows()).toEqual([]);
  });

  it('installs nothing under a slot number whose graph has another name', async () => {
    const subject = await subscriber({ subscribeAs: ON_CHAIN_ID });

    await expect(subject.subscribeProved()).resolves.toBe('not-found');

    expect(await subject.rows()).toEqual([]);
  });

  it('installs nothing under a name hash while the name itself is not known', async () => {
    const subject = await subscriber({ subscribeAs: NAME_HASH });
    // The chain would attest this row: it is keyed by the registered hash.
    await expect(subject.node.resolveFinalizedOnChainAccessPolicyState(NAME_HASH)).resolves.toBe(0);

    await expect(subject.subscribeProved()).resolves.toBe('no-accepted-public-policy');

    expect(subject.chainInstall).not.toHaveBeenCalled();
    subject.expectNoPeerAsked();
    expect(await subject.rows()).toEqual([]);
  });

  it('finishes an install whose flush failed on the next pass', async () => {
    const subject = await subscriber();
    const flush = vi.spyOn(subject.node.store, 'flush').mockRejectedValue(new Error('disk full'));

    await expect(subject.subscribeProved()).resolves.toBe('not-found');
    expect(isPublicMetaDurabilityPending(subject.node.store, NAME)).toBe(true);

    flush.mockRestore();
    await expect(subject.subscribeProved()).resolves.toBe('already-confirmed');
    expect(isPublicMetaDurabilityPending(subject.node.store, NAME)).toBe(false);
    subject.expectNoPeerAsked();
  });

  it('rejects with the caller\'s reason when the caller aborts while the chain is read', async () => {
    const subject = await subscriber();
    const controller = new AbortController();
    vi.spyOn(subject.node, 'resolveActivePublicContextGraphChainProof').mockImplementation(async (_id, _ctx, signal) => {
      if (signal !== controller.signal) return { state: 'unknown', reason: 'unprovable' };
      controller.abort(new Error('caller gave up'));
      throw new Error('aborted');
    });

    await expect(subject.subscribeProved(controller.signal)).rejects.toThrow('caller gave up');

    expect(await subject.rows()).toEqual([]);
  });
});

describe('RFC-64 metadata bootstrap of a plain-named graph this node asked to join', () => {
  const CURATOR_PEER_ID = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
  const GENERATION = `0x${'5c'.repeat(32)}`;
  type Node = DKGAgent & Record<string, any>;

  function localAgentAddress(node: Node): string {
    const [address] = node.localAgents.keys();
    expect(address).toBeDefined();
    return address;
  }

  /** What the join route calls first. */
  const signRequest = (node: Node, id = NAME) => node.signJoinRequest(id, localAgentAddress(node));

  /** The request as the node records it when it sends it to the curator. */
  const requestSent = (node: Node) =>
    node.setRequesterJoinRequestPending(NAME, localAgentAddress(node), GENERATION, CURATOR_PEER_ID);

  /** The curator's approval, as its handler records it. */
  async function approved(node: Node): Promise<void> {
    await requestSent(node);
    await expect(node.applyRequesterJoinDecision(
      NAME, localAgentAddress(node), GENERATION, 'approved', CURATOR_PEER_ID,
    )).resolves.toBe(true);
    node.localApprovedAgentByCG.set(NAME, localAgentAddress(node).toLowerCase());
  }

  /** What a restart leaves of an open request: the store, and nothing in memory. */
  function restarted(node: Node): void {
    node.localApprovedAgentByCG.clear();
    node.requesterJoinStateCache().clear();
  }

  it.each([
    ['a signed request', (node: Node) => signRequest(node)],
    ['a request sent to the curator', requestSent],
    ['an approval', approved],
    ['a request still open after a restart', async (node: Node) => { await requestSent(node); restarted(node); }],
  ])('leaves the definition to the curator after %s', async (_label, before) => {
    const subject = await subscriber({ before, accepted: FINALIZED_PUBLIC_POLICY });

    await expect(subject.subscribeProved()).resolves.toBe('no-accepted-public-policy');
    await expect(subject.activated()).resolves.toBe('no-accepted-public-policy');

    expect(subject.chainInstall).not.toHaveBeenCalled();
    subject.expectNoPeerAsked();
    expect(await subject.rows()).toEqual([]);
  });

  it.each([
    ['approval', approved],
    ['request', (node: Node) => signRequest(node)],
  ])('leaves it to the curator when the %s arrives while the chain is read', async (_label, arrive) => {
    const subject = await subscriber();
    const readChain = subject.node.resolveFinalizedOnChainAccessPolicyState.bind(subject.node);
    let answered = 0;
    vi.spyOn(subject.node, 'resolveActivePublicContextGraphChainProof').mockImplementation(async (id) => {
      expect(await readChain(id)).toBe(0);
      if (answered++ === 0) await arrive(subject.node);
      return { state: 'public' };
    });

    await expect(subject.subscribeProved()).resolves.toBe('not-found');

    expect(subject.chainInstall).toHaveBeenCalledOnce();
    expect(await subject.rows()).toEqual([]);
    expect(isPublicMetaDurabilityPending(subject.node.store, NAME)).toBe(false);
    // The catch-up job's second attempt leaves it to the curator as well.
    await expect(subject.subscribeProved()).resolves.toBe('no-accepted-public-policy');
    expect(await subject.rows()).toEqual([]);
  });

  it('tries again later when its join state cannot be read', async () => {
    const subject = await subscriber();
    const joinState = vi.spyOn(subject.node, 'readRequesterJoinRequestState')
      .mockRejectedValue(new Error('store closed'));

    // A miss: the catch-up job repeats it, and nothing is written until the state is known.
    await expect(subject.subscribeProved()).resolves.toBe('not-found');
    expect(subject.chainInstall).not.toHaveBeenCalled();
    expect(await subject.rows()).toEqual([]);

    joinState.mockRestore();
    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');
  });

  it('writes nothing when its join state can no longer be read after the chain has answered', async () => {
    const subject = await subscriber();
    const readChain = subject.node.resolveFinalizedOnChainAccessPolicyState.bind(subject.node);
    vi.spyOn(subject.node, 'resolveActivePublicContextGraphChainProof').mockImplementation(async (id) => {
      expect(await readChain(id)).toBe(0);
      vi.spyOn(subject.node, 'readRequesterJoinRequestState').mockRejectedValue(new Error('store closed'));
      return { state: 'public' };
    });

    await expect(subject.subscribeProved()).resolves.toBe('not-found');
    expect(await subject.rows()).toEqual([]);
  });

  it('keeps the definition the curator sent', async () => {
    const subject = await subscriber({
      before: async (node) => { await approved(node); await node.store.insert(definition('public')); },
    });

    await expect(subject.subscribeProved()).resolves.toBe('already-confirmed');

    expect(subject.chainInstall).not.toHaveBeenCalled();
  });

  it('installs it from the chain again once the curator has rejected the request', async () => {
    const subject = await subscriber({
      before: async (node) => {
        await signRequest(node);
        await requestSent(node);
        await expect(node.finalizeRequesterJoinRejection({
          contextGraphId: NAME,
          agentAddress: localAgentAddress(node),
          requestGeneration: GENERATION,
          expectedCuratorPeerId: CURATOR_PEER_ID,
          source: 'join-request-outbox-response',
        })).resolves.toBe(true);
      },
    });

    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');
  });

  it('installs it from the chain when only another graph was asked for', async () => {
    const subject = await subscriber({ before: (node) => signRequest(node, 'another-graph') });

    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');
  });

  it.each([
    ['by its hash', (node: Node) => {
      expect(node.stageOnChainContextGraphBindingFromNameHash(NAME_HASH, ON_CHAIN_ID)).toBe(NAME_HASH);
    }],
    // A Core that hosts a graph learns the name from the first share it carries.
    ['by its hash and then by its name', (node: Node) => {
      node.stageOnChainContextGraphBindingFromNameHash(NAME_HASH, ON_CHAIN_ID);
      node.setContextGraphSubscription(NAME, {
        syncMode: 'always-on', subscribed: false, synced: false, pendingMeta: true, onChainHash: NAME_HASH,
      }, { persist: false });
    }],
  ])('installs it from the chain for a graph seen on chain %s before the subscribe', async (label, before) => {
    const subject = await subscriber({ before });
    const row = subject.node.subscribedContextGraphs.get(NAME);
    expect(row).toMatchObject({ subscribed: true, onChainId: ON_CHAIN_ID });
    // The flag outlives the subscribe, so it does not tell an approval.
    if (label.includes('name')) expect(row.pendingMeta).toBe(true);

    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');

    subject.expectNoPeerAsked();
    expect(await subject.rows()).toHaveLength(2);
  });
});
