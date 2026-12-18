// The walk past a straggler (`catchup-straggler-walk.test.ts`) leaves a peer
// still answering only while the catch-up's queries say the agent accepted no
// row of the graph from it, and that the peer has left a request of the graph
// unanswered for the grace. Here those answers come from the agent's own page
// fetch, with nothing recorded by hand: a real agent fetches the graph's
// shared-memory metadata from a peer through a controlled transport, which
// answers one page and then holds the next request open, as the peer that
// delivered a page and hung did. While that request is still open the delivery
// query already names the peer if the page carried rows of the graph, and the
// quiet query names it if the page carried none. Without the lifecycle's
// `onRowsAccepted` and `onRequestSent` wiring neither would, and the walk would
// take that peer for one that delivered nothing, or never take it for one that
// was asked. While the agent is still building that request, or the transport
// is still putting it on a stream to the peer, the peer has not been asked, and
// the quiet query does not name it.
import { afterEach, describe, expect, it } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  contextGraphWorkspaceMetaGraphUri,
  createOperationContext,
} from '@origintrail-official/dkg-core';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { catchupPeersQuietForGrace, catchupPeersThatDeliveredRows } from '../src/catchup-straggler-settle.js';

const CG = 'cg-delivery-recording';
const META_GRAPH = contextGraphWorkspaceMetaGraphUri(CG);
/** Delivers a page, then holds its next request open. */
const STRAGGLER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
/** Asked about alongside it; this agent never fetched from it. */
const QUIET = '12D3KooWAbLiM6Xy2TfXtFpUrXqttnTSuctW8Lo1mkauaijsNrWw';

/** A metadata page of `rows` rows, each in `graph`. */
function metadataPage(graph: string, rows: number): Uint8Array {
  const lines = Array.from({ length: rows }, (_, index) => (
    `<urn:op:${index}> <http://dkg.io/ontology/publishedAt> "2026-12-16T00:00:00Z" <${graph}> .`
  ));
  return new TextEncoder().encode(`${lines.join('\n')}\n`);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const agents: DKGAgent[] = [];
afterEach(async () => {
  while (agents.length > 0) await agents.pop()!.stop().catch(() => {});
});

/**
 * An agent whose sync transport answers the first request with `firstPage`
 * and holds the second open until the test releases it. With `holdSecondBuild`
 * the agent also takes until the test says so to build that second request,
 * and with `holdSecondSubmit` the transport takes until the test says so to put
 * it on a stream to the peer, as admission, a dial or stream negotiation can.
 */
async function agentWithHeldSecondPage(
  firstPage: Uint8Array,
  options: { holdSecondBuild?: boolean; holdSecondSubmit?: boolean } = {},
) {
  const agent = await DKGAgent.create({
    name: 'CatchupDeliveryRecording',
    listenHost: '127.0.0.1',
    chainAdapter: new MockChainAdapter(),
    rfc64CatalogActivation: { enabled: false },
  });
  agents.push(agent);
  const secondAsked = deferred<void>();
  const secondAnswer = deferred<Uint8Array>();
  const secondOpening = deferred<void>();
  const secondSubmitted = deferred<void>();
  let requests = 0;
  const internals = agent as unknown as Record<string, unknown>;
  internals.messenger = {
    sendToPeer: async (_peerId: string, _protocolId: string, _data: Uint8Array, opts?: { onPayloadSubmitted?: () => void }) => {
      requests += 1;
      if (requests === 2 && options.holdSecondSubmit) {
        secondOpening.resolve();
        await secondSubmitted.promise;
      }
      opts?.onPayloadSubmitted?.();
      if (requests === 1) return firstPage;
      secondAsked.resolve();
      return secondAnswer.promise;
    },
  };
  // Request signing is covered by the sync wire suites; this test is about
  // what the agent notes as it accepts a page.
  const secondBuilding = deferred<void>();
  const secondBuilt = deferred<void>();
  let builds = 0;
  internals.buildSyncRequest = async () => {
    builds += 1;
    if (builds === 2 && options.holdSecondBuild) {
      secondBuilding.resolve();
      await secondBuilt.promise;
    }
    return new Uint8Array([1]);
  };
  return {
    agent,
    secondAsked: secondAsked.promise,
    secondBuilding: secondBuilding.promise,
    /** Lets the agent finish building the second request. */
    build: () => secondBuilt.resolve(),
    secondOpening: secondOpening.promise,
    /** Lets the transport put the second request on its stream. */
    submit: () => secondSubmitted.resolve(),
    /** Answers the held request empty: the end of the peer's answer. */
    release: () => secondAnswer.resolve(new Uint8Array(0)),
    requests: () => requests,
  };
}

/** The shared-memory metadata fetch the selected lane makes, through the agent's lifecycle. */
function fetchSharedMemoryMetadata(agent: DKGAgent): Promise<{ quads: unknown[]; completed: boolean }> {
  return (agent as unknown as {
    fetchSyncPages: (...args: unknown[]) => Promise<{ quads: unknown[]; completed: boolean }>;
  }).fetchSyncPages(
    createOperationContext('sync'), STRAGGLER, CG, true, 'meta', META_GRAPH, Date.now() + 60_000, {},
  );
}

describe('the catch-up delivery query, fed by the agent\'s own page fetch', () => {
  it('names a peer as soon as the agent accepts a shared-memory page of the graph from it, while its next request is still open', async () => {
    const node = await agentWithHeldSecondPage(metadataPage(META_GRAPH, 3));
    const jobStartedAtMs = Date.now();

    const fetch = fetchSharedMemoryMetadata(node.agent);
    await node.secondAsked;

    expect(catchupPeersThatDeliveredRows(node.agent, CG, [STRAGGLER, QUIET], jobStartedAtMs))
      .toEqual([STRAGGLER]);
    // Only for this graph.
    expect(catchupPeersThatDeliveredRows(node.agent, 'cg-other', [STRAGGLER], jobStartedAtMs)).toEqual([]);

    node.release();
    const result = await fetch;
    expect(result.completed).toBe(true);
    expect(result.quads).toHaveLength(3);
    expect(node.requests()).toBe(2);
  });

  it('names nobody when the page carried no row of the graph', async () => {
    const node = await agentWithHeldSecondPage(
      metadataPage(contextGraphWorkspaceMetaGraphUri('cg-other'), 3),
    );
    const jobStartedAtMs = Date.now();

    const fetch = fetchSharedMemoryMetadata(node.agent);
    await node.secondAsked;

    expect(catchupPeersThatDeliveredRows(node.agent, CG, [STRAGGLER, QUIET], jobStartedAtMs)).toEqual([]);

    node.release();
    expect((await fetch).quads).toHaveLength(0);
  });

  it('names a peer quiet only while the agent waits on its request of the graph, and not one that delivered rows', async () => {
    const node = await agentWithHeldSecondPage(
      metadataPage(contextGraphWorkspaceMetaGraphUri('cg-other'), 3),
    );
    const jobStartedAtMs = Date.now();

    const fetch = fetchSharedMemoryMetadata(node.agent);
    await node.secondAsked;

    expect(catchupPeersQuietForGrace(node.agent, CG, [STRAGGLER, QUIET], jobStartedAtMs, 0)).toEqual([STRAGGLER]);
    // Not yet for a grace that request has not lasted.
    expect(catchupPeersQuietForGrace(node.agent, CG, [STRAGGLER], jobStartedAtMs, 60_000)).toEqual([]);
    expect(catchupPeersQuietForGrace(node.agent, 'cg-other', [STRAGGLER], jobStartedAtMs, 0)).toEqual([]);

    node.release();
    await fetch;
    // Answered: the agent waits on that peer for nothing now.
    expect(catchupPeersQuietForGrace(node.agent, CG, [STRAGGLER], jobStartedAtMs, 0)).toEqual([]);

    const delivering = await agentWithHeldSecondPage(metadataPage(META_GRAPH, 3));
    const deliveringFetch = fetchSharedMemoryMetadata(delivering.agent);
    await delivering.secondAsked;
    expect(catchupPeersQuietForGrace(delivering.agent, CG, [STRAGGLER], jobStartedAtMs, 0)).toEqual([]);
    delivering.release();
    await deliveringFetch;
  });

  it('names no peer quiet while the agent is still building its request to it', async () => {
    const node = await agentWithHeldSecondPage(
      metadataPage(contextGraphWorkspaceMetaGraphUri('cg-other'), 3), { holdSecondBuild: true },
    );
    const jobStartedAtMs = Date.now();

    const fetch = fetchSharedMemoryMetadata(node.agent);
    await node.secondBuilding;
    // Even for no grace at all: building the request is this node's time.
    expect(catchupPeersQuietForGrace(node.agent, CG, [STRAGGLER], jobStartedAtMs, 0)).toEqual([]);
    expect(node.requests()).toBe(1);

    node.build();
    await node.secondAsked;
    expect(catchupPeersQuietForGrace(node.agent, CG, [STRAGGLER], jobStartedAtMs, 0)).toEqual([STRAGGLER]);

    node.release();
    expect((await fetch).quads).toHaveLength(0);
  });

  it('names no peer quiet while the transport is still putting its request on a stream to it', async () => {
    const node = await agentWithHeldSecondPage(
      metadataPage(contextGraphWorkspaceMetaGraphUri('cg-other'), 3), { holdSecondSubmit: true },
    );
    const jobStartedAtMs = Date.now();

    const fetch = fetchSharedMemoryMetadata(node.agent);
    await node.secondOpening;
    // Even for no grace at all: until the request is on a stream, the peer does not have it.
    expect(catchupPeersQuietForGrace(node.agent, CG, [STRAGGLER], jobStartedAtMs, 0)).toEqual([]);
    expect(node.requests()).toBe(2);

    node.submit();
    await node.secondAsked;
    expect(catchupPeersQuietForGrace(node.agent, CG, [STRAGGLER], jobStartedAtMs, 0)).toEqual([STRAGGLER]);

    node.release();
    expect((await fetch).quads).toHaveLength(0);
  });
});
