// SPDX-License-Identifier: Apache-2.0

/**
 * #3264: a member of a REGISTERED public Context Graph that holds no `_meta`
 * pulls the declaration from its connected peers, as a member of an
 * unregistered graph does.
 *
 * The chain proves the graph's policy, not its declaration. The readiness
 * confirmation (`hasConfirmedMetaState`) is true for such a replica on the
 * chain proof alone, and the bootstrap used to read that as "already
 * confirmed" and ask nobody: the member listed the graph without an access
 * policy, its writes were refused as unknown, and the graph never became
 * synced (devnet suite of #3261, cases 7 and 8). The fake agent below answers
 * that confirmation with `true` throughout.
 *
 * When no connected peer serves the declaration (a member that reaches the
 * graph only through Cores, which hold none), the canonical definition comes
 * from the chain registration itself, through the strict chain proof and the
 * atomic repair that heal configured graphs at start.
 */
import {
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  DKG_ONTOLOGY,
  type ContextGraphIdV1,
  type EvmAddressV1,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';

import type { DKGAgent } from '../src/index.js';
import type { ActivePublicContextGraphChainProof } from '../src/active-public-context-graph-chain-proof.js';
import { holdsAuthoritativePublicDefinitionV1 } from '../src/context-graph-meta-confirmation.js';
import { isPublicMetaDurabilityPending } from '../src/context-graph-public-meta-repair.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { Rfc64MetaBootstrapMethods } from '../src/dkg-agent-rfc64-meta-bootstrap.js';
import { Rfc64CatalogMethods } from '../src/dkg-agent-rfc64-catalog.js';
import { AgentWorkLifetime } from '../src/agent-work-lifetime.js';
import { runCuratorMetaRefreshFromPeer } from '../src/curator-meta-refresh.js';

const OWNER = new ethers.Wallet(`0x${'74'.repeat(32)}`).address.toLowerCase() as EvmAddressV1;
const SERVING_PEER_ID = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const ON_CHAIN_ID = '7';
const ON_CHAIN_ID_PREDICATE = `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`;
const contextGraphId = `${OWNER}/registered-public` as ContextGraphIdV1;
const metaGraph = contextGraphMetaGraphUri(contextGraphId);
const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
const registeredProof = Object.freeze({ contextGraphId, onChainId: ON_CHAIN_ID });

function metaQuad(predicate: string, object: string): Quad {
  return { subject: contextGraphUri, predicate, object, graph: metaGraph };
}

/** The canonical public declaration: what a replica must hold. */
const CANONICAL_PUBLIC_DECLARATION: readonly Quad[] = Object.freeze([
  metaQuad(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH),
  metaQuad(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"public"'),
]);

/** The owner's root `_meta` as a connected peer serves it, chain claims included. */
const SERVED_DECLARATION: readonly Quad[] = Object.freeze([
  ...CANONICAL_PUBLIC_DECLARATION,
  metaQuad(DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${OWNER}`),
  metaQuad(DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, '"registered"'),
  metaQuad(ON_CHAIN_ID_PREDICATE, `"${ON_CHAIN_ID}"`),
]);

interface AcceptedPolicyShape {
  readonly policy: {
    readonly accessPolicy: 0 | 1;
    readonly source: { readonly kind: string; readonly ownerAddress?: string };
  };
}

interface BootstrapAgentOptions {
  /** What the one connected peer serves for the graph's `_meta`. */
  readonly served?: readonly Quad[];
  readonly stopSignal?: AbortSignal;
  /** The accepted RFC-64 policy snapshot, `null` until the catalog holds one. */
  readonly accepted?: AcceptedPolicyShape | null;
  /** The connected peers the bootstrap may ask; default the one serving peer. */
  readonly peers?: readonly string[];
  /** What the strict metadata-bootstrap chain proof answers; default unprovable. */
  readonly chainProof?: () => Promise<ActivePublicContextGraphChainProof>;
}

function createBootstrapAgent(store: OxigraphStore, options: BootstrapAgentOptions = {}) {
  const workLifetime = new AgentWorkLifetime();
  if (!options.stopSignal || options.stopSignal.aborted) workLifetime.close();
  else options.stopSignal.addEventListener('abort', () => workLifetime.close(), { once: true });
  const fetchSyncPages = vi.fn<DKGAgent['fetchSyncPages']>(async () => ({
    quads: [...(options.served ?? SERVED_DECLARATION)],
    checkpointKey: 'registered-public-checkpoint',
    resumedFromOffset: 0,
    completed: true,
  }));
  const refreshMetaSyncedFlags = vi.fn(async () => undefined);
  const resolveActivePublicContextGraphChainProof = vi.fn(
    options.chainProof ?? (async (): Promise<ActivePublicContextGraphChainProof> => (
      { state: 'unknown', reason: 'unprovable' }
    )),
  );
  const invalidateListContextGraphsCache = vi.fn();
  const markDirty = vi.fn();
  const log = { warn: vi.fn(), info: vi.fn() };
  const surface = {
    store,
    workLifetime,
    log,
    peerId: 'local-peer',
    localContextGraphProvenance: { hasLocalCreate: () => false },
    subscribedContextGraphs: new Map([[contextGraphId, { subscribed: true }]]),
    readAcceptedRfc64CatalogAccessSnapshotV1: () => options.accepted ?? null,
    // Readable by chain proof: the answer that used to end the pull.
    hasConfirmedMetaState: vi.fn(async () => true),
    resolveRfc64UnregisteredAuthoritySeedPeersV1: vi.fn(() => [...(options.peers ?? [SERVING_PEER_ID])]),
    resolveActivePublicContextGraphChainProof,
    refreshMetaSyncedFlags,
    // The curator refresh's surface (as in rfc64-meta-bootstrap-binding-guard.test.ts).
    metaRefreshTimestamps: new Map<string, number>(),
    runContextGraphSyncWithBackpressure: async <T>(
      _ctx: OperationContext,
      _contextGraphId: string,
      _lane: 'durable',
      _label: string,
      work: () => Promise<T>,
    ): Promise<T> => work(),
    node: {
      stopSignal: options.stopSignal,
      libp2p: {
        getConnections: () => (options.peers ?? [SERVING_PEER_ID])
          .map(peerId => ({ remotePeer: { toString: () => peerId } })),
      },
    },
    discovery: {},
    fetchSyncPages,
    oversizeTombstoneLog: { record: () => undefined },
    invalidateListContextGraphsCache,
    contextGraphMetaProjection: { markDirty },
    bindSubscriptionOnChainId: vi.fn(),
    recordCgWireId: vi.fn(),
    persistContextGraphSubscription: vi.fn(),
    syncCheckpoints: new Map<string, number>(),
  };
  // The real method chain over this surface; own data properties shadow the
  // base class accessors.
  const agent = Object.defineProperties(
    Object.create(Rfc64MetaBootstrapMethods.prototype) as object,
    Object.getOwnPropertyDescriptors(surface),
  ) as unknown as DKGAgent;
  return {
    agent,
    workLifetime,
    resolveSeedPeers: surface.resolveRfc64UnregisteredAuthoritySeedPeersV1,
    fetchSyncPages,
    refreshMetaSyncedFlags,
    resolveActivePublicContextGraphChainProof,
    invalidateListContextGraphsCache,
    markDirty,
    log,
  };
}

function installSubscriptionLifecycle(agent: DKGAgent) {
  Object.defineProperties(agent, {
      config: { value: { rfc64CatalogExecutionPlan: { selectedAuthority: {} } } },
      forceClearVmReconcileStateForContextGraph: { value: vi.fn() },
      scheduleRfc64CatalogResponsibilityReconciliationV1: { value: vi.fn() },
      contextGraphBindingState: { value: { delete: vi.fn(), applySubscriptionTransition: () => ({ admitted: true }) } },
      resolveWireOnlyContextGraphSubscription: { value: () => null },
      contextGraphNameCommitment: { value: () => `0x${'12'.repeat(32)}` },
      contextGraphWireId: { value: (hash: string) => hash },
      wireIdToLocalCgId: { value: new Map() },
      contextGraphSubscriptionActivations: { value: { updateReadiness: () => false } },
    });
}

function bootstrap(agent: DKGAgent, proof?: typeof registeredProof, signal?: AbortSignal) {
  return agent.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1(contextGraphId, signal, proof);
}

const PUBLIC_ON_CHAIN = async (): Promise<ActivePublicContextGraphChainProof> => ({ state: 'public' });

/** The last info line the bootstrap logged. */
function lastInfo(log: { info: { mock: { calls: unknown[][] } } }): string {
  return String(log.info.mock.calls.at(-1)?.[1]);
}

async function rootMetaRows(store: OxigraphStore): Promise<Array<{ p: string; o: string }>> {
  const result = await store.query(
    `SELECT ?p ?o WHERE { GRAPH <${metaGraph}> { <${contextGraphUri}> ?p ?o } }`,
  );
  if (result.type !== 'bindings') throw new Error('expected _meta bindings');
  return result.bindings.map((row) => ({ p: row['p']!, o: row['o']! }));
}

describe('RFC-64 metadata bootstrap of a registered public graph (#3264)', () => {
  it('pulls the declaration from a connected peer although the chain proof already confirms the graph', async () => {
    const store = new OxigraphStore();
    try {
      const harness = createBootstrapAgent(store);

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('fetched');

      expect(harness.fetchSyncPages).toHaveBeenCalledOnce();
      // A served declaration wins: the chain is read only when no peer serves one.
      expect(harness.resolveActivePublicContextGraphChainProof).not.toHaveBeenCalled();
      const rows = await rootMetaRows(store);
      expect(rows).toContainEqual({ p: DKG_ONTOLOGY.RDF_TYPE, o: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH });
      expect(rows).toContainEqual({ p: DKG_ONTOLOGY.DKG_ACCESS_POLICY, o: '"public"' });
      expect(rows).toContainEqual({ p: DKG_ONTOLOGY.DKG_CURATOR, o: `did:dkg:agent:${OWNER}` });
      // The serving peer is not chain truth: its registration claims stay out.
      expect(rows.some((row) => row.p === ON_CHAIN_ID_PREDICATE)).toBe(false);
      expect(rows.some((row) => row.p === DKG_ONTOLOGY.DKG_REGISTRATION_STATUS)).toBe(false);
      expect(harness.refreshMetaSyncedFlags).toHaveBeenCalledWith([contextGraphId]);
      expect(String(harness.log.info.mock.calls.at(-1)?.[1]))
        .toContain(`RFC-64 metadata bootstrap for "${contextGraphId}" installed the public declaration`);
      await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(true);
    } finally {
      await store.close();
    }
  });

  it('pulls it at receiver activation too, from the accepted finalized-chain policy without a subscribe proof', async () => {
    const store = new OxigraphStore();
    try {
      const harness = createBootstrapAgent(store, {
        accepted: { policy: { accessPolicy: 0, source: { kind: 'finalized-chain' } } },
      });

      await expect(bootstrap(harness.agent)).resolves.toBe('fetched');

      expect(harness.fetchSyncPages).toHaveBeenCalledOnce();
      await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(true);
    } finally {
      await store.close();
    }
  });

  it('asks nobody once the declaration is held', async () => {
    const store = new OxigraphStore();
    try {
      await store.insert([...CANONICAL_PUBLIC_DECLARATION]);
      const harness = createBootstrapAgent(store);

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('already-confirmed');

      expect(harness.fetchSyncPages).not.toHaveBeenCalled();
      expect(harness.resolveActivePublicContextGraphChainProof).not.toHaveBeenCalled();
      expect(harness.refreshMetaSyncedFlags).not.toHaveBeenCalled();
    } finally {
      await store.close();
    }
  });

  it('keeps a miss a miss: a peer that serves no public declaration, and a chain that proves nothing, install nothing', async () => {
    const store = new OxigraphStore();
    try {
      const harness = createBootstrapAgent(store, { served: [] });

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('not-found');

      expect(harness.resolveActivePublicContextGraphChainProof).toHaveBeenCalledOnce();
      expect(await rootMetaRows(store)).toEqual([]);
      expect(harness.refreshMetaSyncedFlags).not.toHaveBeenCalled();
      expect(lastInfo(harness.log)).toContain('the chain attests no public definition now (chain proof unprovable)');
      await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(false);
    } finally {
      await store.close();
    }
  });

  it('holds the definition only with both canonical facts and no contradicting policy', async () => {
    const store = new OxigraphStore();
    try {
      await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(false);
      await store.insert([metaQuad(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH)]);
      await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(false);
      await store.insert([metaQuad(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"public"')]);
      await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(true);
      await store.insert([metaQuad(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"private"')]);
      await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(false);
    } finally {
      await store.close();
    }
  });
});

describe('RFC-64 metadata bootstrap: the definition from the chain when no peer serves one (#3264)', () => {
  /** Exactly the canonical public definition: no curator, no chain claims. */
  async function expectCanonicalDefinitionOnly(store: OxigraphStore): Promise<void> {
    expect(await rootMetaRows(store)).toEqual(expect.arrayContaining([
      { p: DKG_ONTOLOGY.RDF_TYPE, o: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH },
      { p: DKG_ONTOLOGY.DKG_ACCESS_POLICY, o: '"public"' },
    ]));
    expect(await rootMetaRows(store)).toHaveLength(2);
    await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(true);
  }

  it('installs it when the connected peers (Cores that hold none) serve no declaration', async () => {
    const store = new OxigraphStore();
    try {
      const harness = createBootstrapAgent(store, { served: [], chainProof: PUBLIC_ON_CHAIN });

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('chain-attested');

      expect(harness.fetchSyncPages).toHaveBeenCalledOnce();
      expect(harness.resolveActivePublicContextGraphChainProof).toHaveBeenCalledOnce();
      expect(harness.resolveActivePublicContextGraphChainProof.mock.calls[0]?.[0]).toBe(contextGraphId);
      await expectCanonicalDefinitionOnly(store);
      // Listings show it at once, as they do a peer's declaration.
      expect(harness.markDirty).toHaveBeenCalledWith(contextGraphId);
      expect(harness.invalidateListContextGraphsCache).toHaveBeenCalled();
      expect(harness.refreshMetaSyncedFlags).toHaveBeenCalledWith([contextGraphId]);
      expect(lastInfo(harness.log)).toContain(
        `RFC-64 metadata bootstrap for "${contextGraphId}" installed the public definition attested by its chain registration`,
      );
      expect(isPublicMetaDurabilityPending(store, contextGraphId)).toBe(false);
    } finally {
      await store.close();
    }
  });

  it('installs it with no connected peer at all', async () => {
    const store = new OxigraphStore();
    try {
      const harness = createBootstrapAgent(store, { peers: [], chainProof: PUBLIC_ON_CHAIN });

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('chain-attested');

      expect(harness.fetchSyncPages).not.toHaveBeenCalled();
      await expectCanonicalDefinitionOnly(store);
    } finally {
      await store.close();
    }
  });

  it('installs it at receiver activation from a policy accepted from finalized chain state', async () => {
    const store = new OxigraphStore();
    try {
      const harness = createBootstrapAgent(store, {
        served: [],
        accepted: { policy: { accessPolicy: 0, source: { kind: 'finalized-chain' } } },
        chainProof: PUBLIC_ON_CHAIN,
      });

      await expect(bootstrap(harness.agent)).resolves.toBe('chain-attested');

      await expectCanonicalDefinitionOnly(store);
    } finally {
      await store.close();
    }
  });

  it('never reads the chain for a graph whose public policy is not chain evidence', async () => {
    const store = new OxigraphStore();
    try {
      const harness = createBootstrapAgent(store, {
        served: [],
        accepted: { policy: { accessPolicy: 0, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } } },
        chainProof: PUBLIC_ON_CHAIN,
      });

      await expect(bootstrap(harness.agent)).resolves.toBe('not-found');

      expect(harness.resolveActivePublicContextGraphChainProof).not.toHaveBeenCalled();
      expect(await rootMetaRows(store)).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it.each([
    [{ state: 'not-public', reason: 'private' }, 'chain: private'],
    [{ state: 'not-public', reason: 'unregistered' }, 'chain: unregistered'],
    [{ state: 'unknown', reason: 'rpc-failure', detail: 'connection refused' }, 'chain proof rpc-failure'],
  ] as const)('installs nothing when the chain answers %o', async (chainProof, reason) => {
    const store = new OxigraphStore();
    try {
      const harness = createBootstrapAgent(store, { served: [], chainProof: async () => chainProof });

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('not-found');

      expect(await rootMetaRows(store)).toEqual([]);
      expect(harness.refreshMetaSyncedFlags).not.toHaveBeenCalled();
      expect(harness.invalidateListContextGraphsCache).not.toHaveBeenCalled();
      expect(lastInfo(harness.log)).toContain(`the chain attests no public definition now (${reason})`);
    } finally {
      await store.close();
    }
  });

  it('never overwrites a non-public policy held locally', async () => {
    const store = new OxigraphStore();
    try {
      const privateDefinition = [
        metaQuad(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH),
        metaQuad(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"private"'),
      ];
      await store.insert(privateDefinition);
      const harness = createBootstrapAgent(store, { served: [], chainProof: PUBLIC_ON_CHAIN });

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('not-found');

      expect(await rootMetaRows(store)).toEqual(expect.arrayContaining([
        { p: DKG_ONTOLOGY.DKG_ACCESS_POLICY, o: '"private"' },
      ]));
      expect(await rootMetaRows(store)).toHaveLength(2);
      expect(harness.refreshMetaSyncedFlags).not.toHaveBeenCalled();
      expect(lastInfo(harness.log)).toContain('(a non-public policy is held locally)');
    } finally {
      await store.close();
    }
  });

  it('counts a definition another arrival installed meanwhile as held', async () => {
    const store = new OxigraphStore();
    try {
      const harness = createBootstrapAgent(store, { served: [], chainProof: PUBLIC_ON_CHAIN });
      // The peer serves nothing, while another arrival installs the definition.
      harness.fetchSyncPages.mockImplementationOnce(async () => {
        await store.insert([...CANONICAL_PUBLIC_DECLARATION]);
        return { quads: [], checkpointKey: 'registered-public-checkpoint', resumedFromOffset: 0, completed: true };
      });

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('already-confirmed');

      expect(harness.resolveActivePublicContextGraphChainProof).not.toHaveBeenCalled();
      expect(harness.refreshMetaSyncedFlags).toHaveBeenCalledWith([contextGraphId]);
      await expectCanonicalDefinitionOnly(store);
    } finally {
      await store.close();
    }
  });

  it('finishes an install whose flush failed on the next pass, before asking any peer', async () => {
    const store = new OxigraphStore();
    try {
      const flush = store.flush.bind(store);
      let failFlush = true;
      store.flush = async () => {
        if (failFlush) {
          failFlush = false;
          throw new Error('disk full');
        }
        await flush();
      };
      const harness = createBootstrapAgent(store, { served: [], chainProof: PUBLIC_ON_CHAIN });

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('not-found');
      expect(lastInfo(harness.log)).toContain('(install failed (mutation-or-durability): disk full)');
      // Visible in memory, but not durable: it does not count as held.
      expect(isPublicMetaDurabilityPending(store, contextGraphId)).toBe(true);
      expect(harness.refreshMetaSyncedFlags).not.toHaveBeenCalled();

      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('already-confirmed');

      expect(isPublicMetaDurabilityPending(store, contextGraphId)).toBe(false);
      expect(harness.fetchSyncPages).toHaveBeenCalledOnce();
      expect(harness.invalidateListContextGraphsCache).toHaveBeenCalled();
      expect(harness.refreshMetaSyncedFlags).toHaveBeenCalledWith([contextGraphId]);
      await expectCanonicalDefinitionOnly(store);
    } finally {
      await store.close();
    }
  });

  it('leaves an unfinished install to the chain repair when the pass has no chain evidence', async () => {
    const store = new OxigraphStore();
    try {
      const flush = store.flush.bind(store);
      let failFlush = true;
      store.flush = async () => {
        if (failFlush) {
          failFlush = false;
          throw new Error('disk full');
        }
        await flush();
      };
      const harness = createBootstrapAgent(store, { served: [], chainProof: PUBLIC_ON_CHAIN });
      await expect(bootstrap(harness.agent, registeredProof)).resolves.toBe('not-found');
      const activation = createBootstrapAgent(store, {
        accepted: { policy: { accessPolicy: 0, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } } },
      });

      await expect(bootstrap(activation.agent)).resolves.toBe('not-found');

      expect(activation.fetchSyncPages).not.toHaveBeenCalled();
      expect(activation.resolveActivePublicContextGraphChainProof).not.toHaveBeenCalled();
      expect(isPublicMetaDurabilityPending(store, contextGraphId)).toBe(true);
    } finally {
      await store.close();
    }
  });

  it('rejects with the caller\'s reason when the caller aborts while the chain is read', async () => {
    const store = new OxigraphStore();
    try {
      const controller = new AbortController();
      const harness = createBootstrapAgent(store, {
        served: [],
        chainProof: async () => {
          controller.abort(new Error('caller gave up'));
          throw new Error('aborted');
        },
      });

      await expect(bootstrap(harness.agent, registeredProof, controller.signal)).rejects.toThrow('caller gave up');

      expect(await rootMetaRows(store)).toEqual([]);
      expect(harness.refreshMetaSyncedFlags).not.toHaveBeenCalled();
    } finally {
      await store.close();
    }
  });
});


describe('unregistered public definition retry (#3207)', () => {
  it('does not schedule an old initial miss into a reopened agent lifetime', async () => {
    const store = new OxigraphStore(), stop = new AbortController();
    const harness = createBootstrapAgent(store, { stopSignal: stop.signal,
      accepted: { policy: { accessPolicy: 0, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } } } });
    const empty = { quads: [] as Quad[], checkpointKey: 'old-lifetime', resumedFromOffset: 0, completed: true };
    let release!: (value: typeof empty) => void;
    harness.fetchSyncPages.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const initial = bootstrap(harness.agent);
      await vi.waitFor(() => expect(harness.fetchSyncPages).toHaveBeenCalledOnce());
      harness.workLifetime.close(); harness.workLifetime.open();
      release(empty);
      expect(await initial).toBe('not-found');
      expect(harness.workLifetime.physicalRuns.size).toBe(0);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(harness.fetchSyncPages).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { release?.(empty); stop.abort(); await harness.workLifetime.drain(); vi.useRealTimers(); await store.close(); }
  });

  it.each(['delete', 'unsubscribe', 'stop'] as const)('%s cancels a retry queued behind an independent curator refresh', async method => {
    const store = new OxigraphStore(), stop = new AbortController();
    const harness = createBootstrapAgent(store, { stopSignal: stop.signal,
      accepted: { policy: { accessPolicy: 0, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } } } });
    installSubscriptionLifecycle(harness.agent);
    const empty = { quads: [] as Quad[], checkpointKey: 'independent', resumedFromOffset: 0, completed: true };
    let release!: (value: typeof empty) => void;
    harness.fetchSyncPages.mockRejectedValueOnce(new Error('initial miss'))
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      expect(await bootstrap(harness.agent)).toBe('not-found');
      const independent = runCuratorMetaRefreshFromPeer(harness.agent, contextGraphId, SERVING_PEER_ID,
        { force: true, requirePublicDefinition: true, ignoreRegistrationBinding: true, expectedCuratorAddress: OWNER });
      await vi.waitFor(() => expect(harness.fetchSyncPages).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(harness.resolveSeedPeers).toHaveBeenCalledTimes(2));
      expect(harness.fetchSyncPages).toHaveBeenCalledTimes(2);
      if (method === 'delete') LifecycleSyncMethods.prototype.deleteContextGraphSubscription.call(harness.agent, contextGraphId);
      else if (method === 'unsubscribe') LifecycleSyncMethods.prototype.writeContextGraphSubscription.call(harness.agent,
        contextGraphId, { subscribed: false, syncMode: 'always-on', synced: false }, { persist: false });
      else stop.abort();
      // The canonical lifetime retains physical ownership until the predecessor settles.
      expect(harness.workLifetime.physicalRuns.size).toBe(1);
      release(empty);
      await expect(independent).resolves.toBe(false);
      await harness.workLifetime.drain();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(harness.fetchSyncPages).toHaveBeenCalledTimes(2);
      expect(await rootMetaRows(store)).toEqual([]);
      expect(harness.refreshMetaSyncedFlags).not.toHaveBeenCalled();
    } finally { release?.(empty); stop.abort(); await harness.workLifetime.drain(); vi.useRealTimers(); await store.close(); }
  });

  it('rechecks accepted public authority before activating a fetched retry snapshot', async () => {
    const store = new OxigraphStore(), stop = new AbortController();
    const policy = { accessPolicy: 0 as 0 | 1, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } };
    const harness = createBootstrapAgent(store, { stopSignal: stop.signal, accepted: { policy } });
    harness.fetchSyncPages.mockRejectedValueOnce(new Error('initial miss')).mockImplementationOnce(async () => {
      policy.accessPolicy = 1;
      return { quads: [...SERVED_DECLARATION], checkpointKey: 'stale-authority', resumedFromOffset: 0, completed: true };
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      expect(await bootstrap(harness.agent)).toBe('not-found');
      await vi.advanceTimersByTimeAsync(30_000);
      await harness.workLifetime.drain();
      expect(harness.fetchSyncPages).toHaveBeenCalledTimes(2);
      expect(await rootMetaRows(store)).toEqual([]);
      expect(harness.refreshMetaSyncedFlags).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { stop.abort(); await harness.workLifetime.drain(); vi.useRealTimers(); await store.close(); }
  });

  it.each((['subject', 'staged'] as const).flatMap(path =>
    (['authority', 'unsubscribe', 'delete', 'stop'] as const).map(cancellation => [path, cancellation] as const),
  ))('cancels queued %s activation on %s', async (path, cancellation) => {
    const store = new OxigraphStore(), stop = new AbortController();
    const policy = { accessPolicy: 0 as 0 | 1, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } };
    const harness = createBootstrapAgent(store, { stopSignal: stop.signal, accepted: { policy } });
    installSubscriptionLifecycle(harness.agent);
    const service = {
      acceptedPolicySnapshot: () => ({ policyDigest: 'old' }),
      acceptPolicySnapshot: (input: { policyDigest: string }) => { policy.accessPolicy = 1; return { ...input, policy }; },
      deactivateReceiverContextGraph: vi.fn(),
    };
    Object.defineProperties(harness.agent, {
      requireRfc64PublicCatalogServiceV1: { value: () => service },
      clearRfc64CatalogOperationalTargetsV1: { value: Rfc64CatalogMethods.prototype.clearRfc64CatalogOperationalTargetsV1 },
      rfc64CatalogReplayRecoveryRuntimeV1: { value: () => ({ clear: vi.fn() }) },
    });
    let release!: () => void, held = false;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const activate = async (signal: AbortSignal | undefined) => {
      held = true;
      await barrier;
      signal?.throwIfAborted();
    };
    if (path === 'subject') {
      const replace = store.replaceSubject.bind(store);
      vi.spyOn(store, 'replaceSubject').mockImplementation(async (graph, subject, rows, options) => {
        if (subject === contextGraphUri) await activate(options?.signal);
        return replace(graph, subject, rows, options);
      });
    } else {
      Object.defineProperty(store, 'replaceSubject', { value: undefined });
      const update = store.update.bind(store);
      vi.spyOn(store, 'update').mockImplementation(async (query, options) => {
        if (options?.source === 'agent.metaRefresh.replace') await activate(options.signal);
        return update(query, options);
      });
    }
    harness.fetchSyncPages.mockRejectedValueOnce(new Error('initial miss'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      expect(await bootstrap(harness.agent)).toBe('not-found');
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(held).toBe(true));
      if (path === 'staged') expect((await store.listGraphs()).some(g => g.startsWith('urn:dkg:curator-meta-refresh:'))).toBe(true);
      if (cancellation === 'authority') {
        Rfc64CatalogMethods.prototype.acceptRfc64CatalogAccessSnapshotV1.call(harness.agent, {
          policy: { ...policy, contextGraphId, networkId: 'test' }, policyDigest: 'replacement',
        } as unknown as Parameters<DKGAgent['acceptRfc64CatalogAccessSnapshotV1']>[0]);
      } else if (cancellation === 'unsubscribe') {
        LifecycleSyncMethods.prototype.writeContextGraphSubscription.call(harness.agent,
          contextGraphId, { subscribed: false, syncMode: 'always-on', synced: false }, { persist: false });
      } else if (cancellation === 'delete') LifecycleSyncMethods.prototype.deleteContextGraphSubscription.call(harness.agent, contextGraphId);
      else stop.abort();
      release();
      await harness.workLifetime.drain();
      expect(await rootMetaRows(store)).toEqual([]);
      expect(harness.refreshMetaSyncedFlags).not.toHaveBeenCalled();
      expect((await store.listGraphs()).filter(g => g.startsWith('urn:dkg:curator-meta-refresh:'))).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { release(); stop.abort(); await harness.workLifetime.drain(); vi.useRealTimers(); await store.close(); }
  });

  it('coalesces matching queued owners and serializes a different owner behind that generation', async () => {
    const store = new OxigraphStore();
    const harness = createBootstrapAgent(store);
    const empty = { quads: [] as Quad[], checkpointKey: 'empty', resumedFromOffset: 0, completed: true };
    const releases: Array<() => void> = [];
    harness.fetchSyncPages.mockImplementation(() => new Promise(resolve => releases.push(() => resolve(empty))));
    const owner = () => ({ signal: new AbortController().signal, isCurrent: () => true });
    const options = { force: true, requirePublicDefinition: true, ignoreRegistrationBinding: true, expectedCuratorAddress: OWNER };
    try {
      const a = runCuratorMetaRefreshFromPeer(harness.agent, contextGraphId, SERVING_PEER_ID, options);
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      const bOptions = { ...options, executionOwner: owner() };
      const b = runCuratorMetaRefreshFromPeer(harness.agent, contextGraphId, SERVING_PEER_ID, bOptions);
      expect(runCuratorMetaRefreshFromPeer(harness.agent, contextGraphId, SERVING_PEER_ID, bOptions)).toBe(b);
      const c = runCuratorMetaRefreshFromPeer(harness.agent, contextGraphId, SERVING_PEER_ID, { ...options, executionOwner: owner() });
      expect(releases).toHaveLength(1);
      releases[0]!(); await a;
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      releases[1]!(); await b;
      await vi.waitFor(() => expect(releases).toHaveLength(3));
      releases[2]!(); await c;
      expect(harness.fetchSyncPages).toHaveBeenCalledTimes(3);
    } finally { for (const release of releases) release(); await store.close(); }
  });

  it('tries later connected peers after the first peer misses during a background retry', async () => {
    const store = new OxigraphStore(), stop = new AbortController();
    const emptyPeer = '12D3KooWNBE8KjvhrwgYHqXqoLiSk7cHz2KkhuAyhdHjwCibhzeA';
    const harness = createBootstrapAgent(store, { peers: [emptyPeer, SERVING_PEER_ID], stopSignal: stop.signal,
      accepted: { policy: { accessPolicy: 0, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } } } });
    let available = false;
    harness.fetchSyncPages.mockImplementation(async (_ctx, peerId) => ({
      quads: available && peerId === SERVING_PEER_ID ? [...SERVED_DECLARATION] : [],
      checkpointKey: 'two-peer-retry', resumedFromOffset: 0, completed: true,
    }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      expect(await bootstrap(harness.agent)).toBe('not-found');
      expect(harness.fetchSyncPages.mock.calls.map(call => call[1])).toEqual([emptyPeer, SERVING_PEER_ID]);
      available = true;
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(harness.refreshMetaSyncedFlags).toHaveBeenCalledWith([contextGraphId]));
      expect(harness.fetchSyncPages.mock.calls.map(call => call[1])).toEqual([
        emptyPeer, SERVING_PEER_ID, emptyPeer, SERVING_PEER_ID,
      ]);
      expect(await holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).toBe(true);
      expect(harness.resolveActivePublicContextGraphChainProof).not.toHaveBeenCalled();
      expect(harness.agent.bindSubscriptionOnChainId).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(harness.fetchSyncPages).toHaveBeenCalledTimes(4);
    } finally { stop.abort(); vi.useRealTimers(); await store.close(); }
  });

  it.each(['disconnected', 'transport failure'] as const)('recovers without another subscribe after %s', async failure => {
    const store = new OxigraphStore(), stop = new AbortController();
    const peers: string[] = failure === 'disconnected' ? [] : [SERVING_PEER_ID];
    const harness = createBootstrapAgent(store, { peers, stopSignal: stop.signal,
      accepted: { policy: { accessPolicy: 0, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } } } });
    if (failure === 'transport failure') harness.fetchSyncPages.mockRejectedValueOnce(new Error('stream reset'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      expect(await bootstrap(harness.agent)).toBe(failure === 'disconnected' ? 'no-connected-peers' : 'not-found');
      expect(await rootMetaRows(store)).toEqual([]);
      if (!peers.length) peers.push(SERVING_PEER_ID);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(harness.fetchSyncPages).toHaveBeenCalledTimes(failure === 'disconnected' ? 0 : 1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(harness.refreshMetaSyncedFlags).toHaveBeenCalledWith([contextGraphId]));
      expect(await holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).toBe(true);
      expect(harness.resolveActivePublicContextGraphChainProof).not.toHaveBeenCalled();
      expect(harness.agent.bindSubscriptionOnChainId).not.toHaveBeenCalled();
      const count = harness.fetchSyncPages.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(harness.fetchSyncPages).toHaveBeenCalledTimes(count);
    } finally { stop.abort(); vi.useRealTimers(); await store.close(); }
  });

  it('does not fetch if a definition arrived through another path while waiting', async () => {
    const store = new OxigraphStore(), stop = new AbortController();
    const peers: string[] = [];
    const harness = createBootstrapAgent(store, { peers, stopSignal: stop.signal,
      accepted: { policy: { accessPolicy: 0, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } } } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      expect(await bootstrap(harness.agent)).toBe('no-connected-peers');
      await store.insert([...CANONICAL_PUBLIC_DECLARATION]); peers.push(SERVING_PEER_ID);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
      expect(harness.fetchSyncPages).not.toHaveBeenCalled();
    } finally { stop.abort(); vi.useRealTimers(); await store.close(); }
  });

  it.each(['delete', 'set unsubscribed'] as const)('%s aborts a pending retry and a new subscription gets fresh work', async method => {
    const store = new OxigraphStore(), stop = new AbortController();
    const harness = createBootstrapAgent(store, { stopSignal: stop.signal,
      accepted: { policy: { accessPolicy: 0, source: { kind: 'owner-signed-unregistered', ownerAddress: OWNER } } } });
    installSubscriptionLifecycle(harness.agent);
    const response = { quads: [...SERVED_DECLARATION], checkpointKey: 'retry', resumedFromOffset: 0, completed: true };
    let release!: (value: typeof response) => void;
    harness.fetchSyncPages.mockRejectedValueOnce(new Error('disconnected'))
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      expect(await bootstrap(harness.agent)).toBe('not-found');
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(harness.fetchSyncPages).toHaveBeenCalledTimes(2));
      const request = harness.fetchSyncPages.mock.calls[1] as unknown as [...unknown[], { signal: AbortSignal }];
      const signal = (request[7] as { signal: AbortSignal }).signal;
      expect(signal.aborted).toBe(false);
      if (method === 'delete') {
        expect(LifecycleSyncMethods.prototype.deleteContextGraphSubscription.call(harness.agent, contextGraphId)).toBe(true);
      } else {
        const result = LifecycleSyncMethods.prototype.writeContextGraphSubscription.call(harness.agent,
          contextGraphId, { subscribed: false, syncMode: 'always-on', synced: false }, { persist: false });
        expect(result.subscription.subscribed).toBe(false);
        expect(Reflect.get(harness.agent, 'subscribedContextGraphs').get(contextGraphId)).toBe(result.subscription);
      }
      expect(signal.aborted).toBe(true);
      release(response);
      expect(await bootstrap(harness.agent)).toBe('not-subscribed');
      expect(await rootMetaRows(store)).toEqual([]);
      const subscriptions = Reflect.get(harness.agent, 'subscribedContextGraphs') as Map<string, { subscribed: boolean }>;
      subscriptions.set(contextGraphId, { subscribed: true });
      expect(await bootstrap(harness.agent)).toBe('fetched');
      expect(await holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { release?.(response); stop.abort(); vi.useRealTimers(); await store.close(); }
  });

});
