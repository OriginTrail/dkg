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

  /** What the join route calls first. It sends nothing yet. */
  const signRequest = (node: Node, id = NAME) => node.signJoinRequest(id, localAgentAddress(node));

  /** The whole join request; `send` stands for the way to the curator's peer and its answer. */
  async function askToJoin(node: Node, send: () => Promise<unknown>, id = NAME): Promise<unknown> {
    node.peerResolver = { connect: async () => { throw new Error('no route'); } };
    node.messenger = { sendReliable: send };
    return node.forwardJoinRequest(id, await signRequest(node, id), undefined, CURATOR_PEER_ID);
  }
  const answer = (body: unknown) => async () => ({
    delivered: true, response: new TextEncoder().encode(JSON.stringify(body)),
  });
  const accepted = answer({ ok: true });
  const queued = async () => ({ delivered: false, error: 'queued' });
  const refused = answer({ ok: false, error: 'unknown CG' });
  const unsendable = async () => { throw new Error('outbox closed'); };

  /** The request as the node records it when it sends it to the curator. */
  const requestSent = (node: Node) =>
    node.setRequesterJoinRequestPending(NAME, localAgentAddress(node), GENERATION, CURATOR_PEER_ID);

  /** The curator's approval, as its handler records it. */
  async function approved(node: Node): Promise<void> {
    await requestSent(node);
    await expect(node.decideRequesterJoinRequest(
      NAME, localAgentAddress(node), GENERATION, 'approved', CURATOR_PEER_ID,
    )).resolves.toMatchObject({ kind: 'approved' });
    node.localApprovedAgentByCG.set(NAME, localAgentAddress(node).toLowerCase());
  }

  /** What a restart leaves of an open request: the store, and nothing in memory. */
  function restarted(node: Node): void {
    node.localApprovedAgentByCG.clear();
    node.requesterJoinStateCache().clear();
  }

  it.each([
    ['a request the curator received', (node: Node) => askToJoin(node, accepted)],
    ['a request that waits to be sent', (node: Node) => askToJoin(node, queued)],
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
    ['request', (node: Node) => askToJoin(node, accepted)],
  ])('leaves it to the curator when the %s arrives while the chain is read', async (_label, arrive) => {
    const subject = await subscriber();
    const readChain = subject.node.resolveFinalizedOnChainAccessPolicyState.bind(subject.node);
    // The subscription's own checks read the chain too: whoever is first, all wait for it.
    let arrival: Promise<unknown> | undefined;
    vi.spyOn(subject.node, 'resolveActivePublicContextGraphChainProof').mockImplementation(async (id) => {
      expect(await readChain(id)).toBe(0);
      await (arrival ??= arrive(subject.node));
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
        await requestSent(node);
        node.localApprovedAgentByCG.set(NAME, localAgentAddress(node).toLowerCase());
        await expect(node.finalizeRequesterJoinRejection({
          contextGraphId: NAME,
          agentAddress: localAgentAddress(node),
          requestGeneration: GENERATION,
          expectedCuratorPeerId: CURATOR_PEER_ID,
          verdict: 'refused',
          source: 'join-request-outbox-response',
        })).resolves.toBe(true);
      },
    });

    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');
  });

  it('installs it from the chain when only another graph was asked for', async () => {
    const subject = await subscriber({ before: (node) => askToJoin(node, accepted, 'another-graph') });

    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');
  });

  it.each([
    ['refused at once', refused, { delivered: 0, refusal: 'unknown CG' }],
    ['not sent at all', unsendable, { delivered: 0 }],
  ])('installs it from the chain when the request was %s', async (_label, send, result) => {
    const subject = await subscriber({
      before: async (node) => { await expect(askToJoin(node, send)).resolves.toMatchObject(result); },
    });

    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');
  });

  it('installs it from the chain when a request was only signed', async () => {
    const subject = await subscriber({ before: (node) => signRequest(node) });

    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');
  });

  it('keeps an earlier approval when a later request of another agent is refused', async () => {
    const subject = await subscriber({ before: approved });
    const { node } = subject;
    const first = localAgentAddress(node);
    const second = (await node.registerAgent('second-member')).agentAddress;
    node.messenger = { sendReliable: refused };
    node.peerResolver = { connect: async () => { throw new Error('no route'); } };

    await node.forwardJoinRequest(NAME, await node.signJoinRequest(NAME, second), undefined, CURATOR_PEER_ID);

    expect(node.localApprovedAgentByCG.get(NAME)).toBe(first.toLowerCase());
  });

  /** Two local agents ask, the first one while the second one's request is on its way. */
  async function twoAsk(node: Node, first: () => Promise<unknown>, second: () => Promise<unknown>) {
    const one = localAgentAddress(node);
    const two = (await node.registerAgent('second-member')).agentAddress;
    const ends = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    const onTheWay = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    node.peerResolver = { connect: async () => { throw new Error('no route'); } };
    node.messenger = { sendReliable: async (_peer: string, _protocol: string, payload: Uint8Array) => {
      const { delegation } = JSON.parse(new TextDecoder().decode(payload));
      const index = delegation.agentAddress.toLowerCase() === one.toLowerCase() ? 0 : 1;
      onTheWay[index].resolve();
      await ends[index].promise;
      return index === 0 ? first() : second();
    } };
    const ask = async (address: string) => node.forwardJoinRequest(
      NAME, await node.signJoinRequest(NAME, address), undefined, CURATOR_PEER_ID,
    );
    const asking = [ask(one)];
    await onTheWay[0].promise;
    asking.push(ask(two));
    await onTheWay[1].promise;
    expect(node.localApprovedAgentByCG.get(NAME)).toBe(two.toLowerCase());
    for (const index of [0, 1] as const) {
      ends[index].resolve();
      await asking[index];
    }
    return { one: one.toLowerCase() };
  }

  it('installs it from the chain when the requests of two agents failed one after the other', async () => {
    const subject = await subscriber({ before: (node) => twoAsk(node, refused, unsendable) });

    expect(subject.node.localApprovedAgentByCG.has(NAME)).toBe(false);
    await expect(subject.subscribeProved()).resolves.toBe('chain-attested');
  });

  it('goes back to the first agent when only the second one\'s request failed', async () => {
    const subject = await subscriber();
    const { one } = await twoAsk(subject.node, accepted, refused);

    expect(subject.node.localApprovedAgentByCG.get(NAME)).toBe(one);
  });

  it('does not go back to an agent whose request the curator rejected meanwhile', async () => {
    const subject = await subscriber();
    const { node } = subject;
    await twoAsk(node, accepted, async () => {
      const member = localAgentAddress(node);
      const { requestGeneration } = await node.readRequesterJoinRequestState(NAME, member);
      await expect(node.finalizeRequesterJoinRejection({
        contextGraphId: NAME, agentAddress: member, requestGeneration,
        expectedCuratorPeerId: CURATOR_PEER_ID, verdict: 'rejected', source: 'join-rejected',
      })).resolves.toBe(true);
      return refused();
    });

    expect(node.localApprovedAgentByCG.has(NAME)).toBe(false);
  });

  it.each([
    ['another agent', false], ['the same agent', true],
  ])('goes back to an approval that has no request on record when a request of %s fails', async (_label, same) => {
    const subject = await subscriber();
    const { node } = subject;
    const first = localAgentAddress(node).toLowerCase();
    // As a start restores it from the membership an older version saved.
    node.localApprovedAgentByCG.set(NAME, first);
    const second = same ? localAgentAddress(node) : (await node.registerAgent('second-member')).agentAddress;
    node.messenger = { sendReliable: refused };
    node.peerResolver = { connect: async () => { throw new Error('no route'); } };

    await node.forwardJoinRequest(NAME, await node.signJoinRequest(NAME, second), undefined, CURATOR_PEER_ID);

    expect(node.localApprovedAgentByCG.get(NAME)).toBe(first);
  });

  it.each([
    ['takes the entry back', false],
    ['keeps the entry of an approval', true],
  ])('%s when the join state cannot be put back after a failed request', async (_label, approvedMeanwhile) => {
    const subject = await subscriber();
    const { node } = subject;
    const member = localAgentAddress(node);
    vi.spyOn(node, 'restoreRequesterJoinStateAfterFailedForward').mockRejectedValue(new Error('store closed'));

    await expect(askToJoin(node, async () => {
      if (approvedMeanwhile) {
        const { requestGeneration } = await node.readRequesterJoinRequestState(NAME, member);
        await node.decideRequesterJoinRequest(NAME, member, requestGeneration, 'approved', CURATOR_PEER_ID);
      }
      return refused();
    })).rejects.toThrow('store closed');

    expect(node.localApprovedAgentByCG.get(NAME)).toBe(approvedMeanwhile ? member.toLowerCase() : undefined);
  });

  it('keeps the entry of an approval that arrives before the request ends in an error', async () => {
    const subject = await subscriber();
    const { node } = subject;
    const member = localAgentAddress(node);
    await askToJoin(node, async () => {
      // The curator approves while its answer is still on the way, and the answer gets lost.
      const { requestGeneration } = await node.readRequesterJoinRequestState(NAME, member);
      expect(node.localApprovedAgentByCG.get(NAME)).toBe(member.toLowerCase());
      await expect(node.decideRequesterJoinRequest(NAME, member, requestGeneration, 'approved', CURATOR_PEER_ID))
        .resolves.toMatchObject({ kind: 'approved' });
      throw new Error('connection reset');
    });

    expect(node.localApprovedAgentByCG.get(NAME)).toBe(member.toLowerCase());
    await expect(subject.subscribeProved()).resolves.toBe('no-accepted-public-policy');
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
