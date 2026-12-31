import { describe, expect, it, vi } from 'vitest';
import { SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import {
  DEFAULT_SYSTEM_CONTEXT_GRAPH_PRIORITY,
  SYNC_ADMISSION_SOURCES,
  contextGraphPriority,
  countSyncPriorityClasses,
  normalizeSyncAdmissionSource,
  normalizeSyncContextGraphPriorities,
  orderContextGraphIdsByPriority,
  resolveSyncContextGraphPriorities,
  syncPriorityClass,
  validateSyncResponderSnapshotLimitsConfig,
} from '../src/sync/policy.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { authoritativeSyncPeerId, resolveCuratorSyncPeer } from '../src/dkg-agent-cg-resolve.js';

describe('sync Context Graph policy', () => {
  it('normalizes safe integer priorities and preserves stable input order for ties', () => {
    const priorities = normalizeSyncContextGraphPriorities({ high: 10, low: -4, tied: 10 });
    expect(orderContextGraphIdsByPriority(
      ['default-a', 'low', 'high', 'default-b', 'tied', 'high'],
      priorities,
    )).toEqual(['high', 'tied', 'default-a', 'default-b', 'low']);
    expect(contextGraphPriority(priorities, 'unknown')).toBe(0);
    expect(Object.isFrozen(priorities)).toBe(true);
  });

  it('allows preconfigured unknown IDs but rejects empty IDs and unsafe priorities', () => {
    expect(normalizeSyncContextGraphPriorities({ 'future-graph': -1 })).toEqual({ 'future-graph': -1 });
    expect(() => normalizeSyncContextGraphPriorities({ '': 1 })).toThrow(/syncContextGraphPriorities/);
    expect(() => normalizeSyncContextGraphPriorities({ graph: Number.MAX_SAFE_INTEGER + 1 }))
      .toThrow(/syncContextGraphPriorities\.graph/);
  });

  it('ignores Object.prototype members when looking up a Context Graph ID', () => {
    // The sync responder looks up peer-requested graph IDs here.
    const resolved = resolveSyncContextGraphPriorities({ 'user-a': 5 });
    for (const contextGraphId of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(contextGraphPriority(resolved, contextGraphId)).toBe(0);
      expect(contextGraphPriority({}, contextGraphId)).toBe(0);
    }
  });

  it('keeps an own "__proto__" priority through normalize and resolve', () => {
    // Parsed like the daemon's JSON config, which makes "__proto__" an own key.
    const config = JSON.parse('{"__proto__": 5, "constructor": -3}');
    const resolved = resolveSyncContextGraphPriorities(config);
    expect(contextGraphPriority(normalizeSyncContextGraphPriorities(config), '__proto__')).toBe(5);
    expect(contextGraphPriority(resolved, '__proto__')).toBe(5);
    expect(contextGraphPriority(resolved, 'constructor')).toBe(-3);
    expect(countSyncPriorityClasses(resolved).elevated).toBe(1);
    expect(Object.isFrozen(resolved)).toBe(true);
  });

  it('uses bounded priority classes and counts configured entries only', () => {
    expect(syncPriorityClass(9)).toBe('elevated');
    expect(syncPriorityClass(0)).toBe('default');
    expect(syncPriorityClass(-9)).toBe('deprioritized');
    expect(countSyncPriorityClasses({ a: 1, b: 0, c: -1, d: 2 })).toEqual({
      elevated: 2,
      default: 1,
      deprioritized: 1,
    });
  });
});

describe('system Context Graph default deprioritization', () => {
  const systemIds = Object.values(SYSTEM_CONTEXT_GRAPHS) as string[];

  it('resolves defaults for every system graph the operator did not configure', () => {
    for (const config of [undefined, {}]) {
      const resolved = resolveSyncContextGraphPriorities(config);
      for (const systemId of systemIds) {
        expect(resolved[systemId]).toBe(DEFAULT_SYSTEM_CONTEXT_GRAPH_PRIORITY);
      }
      expect(Object.isFrozen(resolved)).toBe(true);
    }
    // The plain normalizer stays default-free: the defaults enter exactly once,
    // at the resolve step, so a config round-trip cannot re-apply them.
    expect(normalizeSyncContextGraphPriorities({})).toEqual({});
  });

  it('lets an explicit operator value win — positive, zero, and negative', () => {
    const resolved = resolveSyncContextGraphPriorities({
      [SYSTEM_CONTEXT_GRAPHS.AGENTS]: 0,
      [SYSTEM_CONTEXT_GRAPHS.ONTOLOGY]: 7,
      'user-bulk': -3,
    });
    // Explicit 0 is a real override back to ordinary scheduling, not "unset".
    expect(resolved[SYSTEM_CONTEXT_GRAPHS.AGENTS]).toBe(0);
    expect(resolved[SYSTEM_CONTEXT_GRAPHS.ONTOLOGY]).toBe(7);
    expect(resolved['user-bulk']).toBe(-3);
    expect(resolveSyncContextGraphPriorities({
      [SYSTEM_CONTEXT_GRAPHS.AGENTS]: -1,
    })[SYSTEM_CONTEXT_GRAPHS.AGENTS]).toBe(-1);
  });

  it('orders system graphs after all user graphs, even explicitly deprioritized ones', () => {
    const resolved = resolveSyncContextGraphPriorities({ 'user-bulk': -3 });
    expect(orderContextGraphIdsByPriority(
      [SYSTEM_CONTEXT_GRAPHS.AGENTS, 'user-a', SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, 'user-bulk', 'user-b'],
      resolved,
    )).toEqual([
      'user-a', 'user-b', 'user-bulk',
      SYSTEM_CONTEXT_GRAPHS.AGENTS, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
    ]);
    // An elevated override moves a system graph ahead of default user graphs.
    expect(orderContextGraphIdsByPriority(
      ['user-a', SYSTEM_CONTEXT_GRAPHS.ONTOLOGY],
      resolveSyncContextGraphPriorities({ [SYSTEM_CONTEXT_GRAPHS.ONTOLOGY]: 1 }),
    )).toEqual([SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, 'user-a']);
  });

  it('sorts system graphs last through the read-side backstop for unresolved maps', () => {
    // Callers holding a raw config (or none) must not lose the invariant.
    expect(contextGraphPriority(undefined, SYSTEM_CONTEXT_GRAPHS.AGENTS))
      .toBe(DEFAULT_SYSTEM_CONTEXT_GRAPH_PRIORITY);
    expect(contextGraphPriority({}, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY))
      .toBe(DEFAULT_SYSTEM_CONTEXT_GRAPH_PRIORITY);
    expect(contextGraphPriority(undefined, 'user-a')).toBe(0);
    expect(contextGraphPriority({ [SYSTEM_CONTEXT_GRAPHS.AGENTS]: 0 }, SYSTEM_CONTEXT_GRAPHS.AGENTS)).toBe(0);
    expect(orderContextGraphIdsByPriority(
      [SYSTEM_CONTEXT_GRAPHS.AGENTS, 'user-a'],
      undefined,
    )).toEqual(['user-a', SYSTEM_CONTEXT_GRAPHS.AGENTS]);
  });

  it('reports the defaults in the resolved class counts', () => {
    // The "Resolved sync policy" boot log counts the RESOLVED map, so an
    // operator can see the system graphs running deprioritized without
    // having configured anything.
    expect(countSyncPriorityClasses(resolveSyncContextGraphPriorities({ urgent: 5 })))
      .toEqual({ elevated: 1, default: 0, deprioritized: systemIds.length });
    expect(countSyncPriorityClasses(resolveSyncContextGraphPriorities({
      [SYSTEM_CONTEXT_GRAPHS.AGENTS]: 0,
    }))).toEqual({ elevated: 0, default: 1, deprioritized: systemIds.length - 1 });
  });
});

describe('sync responder snapshot config validation', () => {
  it('accepts positive safe integer leaves', () => {
    expect(() => validateSyncResponderSnapshotLimitsConfig({
      global: { rows: 10, bytesEstimate: 20 },
      local: { rows: 5, bytesEstimate: 10 },
    })).not.toThrow();
  });

  it.each([
    ['global.rows', { global: { rows: 0 } }],
    ['global.bytesEstimate', { global: { bytesEstimate: 1.5 } }],
    ['local.rows', { local: { rows: -1 } }],
    ['local.bytesEstimate', { local: { bytesEstimate: Number.MAX_SAFE_INTEGER + 1 } }],
  ])('reports the exact invalid leaf path %s', (path, config) => {
    expect(() => validateSyncResponderSnapshotLimitsConfig(config))
      .toThrow(`syncResponderSnapshotLimits.${path}`);
  });
});

describe('normalizeSyncAdmissionSource', () => {
  it('passes through every declared admission origin', () => {
    for (const source of SYNC_ADMISSION_SOURCES) {
      expect(normalizeSyncAdmissionSource(source)).toBe(source);
    }
  });

  it('clamps unknown, absent, and identifier-bearing origins to `unspecified`', () => {
    // These values become metric and log dimensions on the node-wide
    // `sync-global` scheduler, so the label space is a contract: an unbounded
    // or identifier-bearing origin would re-open the correlation-identifier
    // leak that collapsing the operation label was added to close, and would
    // multiply the diagnostic cardinality.
    expect(normalizeSyncAdmissionSource(undefined)).toBe('unspecified');
    expect(normalizeSyncAdmissionSource('')).toBe('unspecified');
    expect(normalizeSyncAdmissionSource('Catchup-Foreground')).toBe('unspecified');
    expect(normalizeSyncAdmissionSource('durable:urn:cg:private:abc')).toBe('unspecified');
    expect(normalizeSyncAdmissionSource('__proto__')).toBe('unspecified');
    expect(normalizeSyncAdmissionSource('toString')).toBe('unspecified');
  });

  it('keeps the declared origin set small and free of punctuation', () => {
    expect(new Set(SYNC_ADMISSION_SOURCES).size).toBe(SYNC_ADMISSION_SOURCES.length);
    expect(SYNC_ADMISSION_SOURCES.length).toBeLessThanOrEqual(12);
    for (const source of SYNC_ADMISSION_SOURCES) {
      expect(source).toMatch(/^[a-z][a-z-]*$/);
    }
  });
});

/**
 * These drive the REAL resolver — `resolveCuratorSyncPeer` and the two
 * lifecycle methods on their actual prototypes — not a stub of it. Which of
 * the two routes produced a peer id is what decides whether one peer's answer
 * may stand for a whole Context Graph, and that decision is made inside the
 * resolver, so stubbing it out would leave the interesting half untested.
 */
describe('curator sync-peer provenance', () => {
  const CG = 'cg/provenance';
  const HINT = '12D3KooWBootstrapHint';
  const CURATOR = '12D3KooWMetadataCurator';

  type MetaFacts = {
    curator?: string;
    curators?: string[];
    creator?: string;
    creators?: string[];
    declared?: boolean;
    accessPolicy?: string;
  };

  /**
   * Shape a fixture the way the projection actually shapes a record.
   *
   * `applyFact` records ONE declared curator twice — `pushUnique(record.curators,
   * o)` AND `record.curator ??= o` — so a real single-curator graph arrives with
   * `curators.length === 1` and a matching scalar, i.e. two entries once the
   * scalar is prepended. Fixtures that set only the scalar and leave the array
   * empty do NOT look like production, and a cardinality bug that rejects every
   * real graph would pass against them. Deriving the arrays here keeps every
   * fixture in the production shape by construction.
   */
  function projected(facts: MetaFacts) {
    return {
      ...facts,
      curators: facts.curators ?? (facts.curator ? [facts.curator] : []),
      creators: facts.creators ?? (facts.creator ? [facts.creator] : []),
    };
  }

  /**
   * `getCgMeta` is the MERGED projection (`_meta` + AGENTS + `_catalog` +
   * ONTOLOGY); `getOwnCgMetaFacts` is what the Context Graph declared about
   * itself. `ownMeta` defaults to `meta` — the ordinary case where they agree —
   * so any test exercising the difference has to say so out loud.
   *
   * `ownMeta` also carries a COMPLETE canonical definition by default
   * (`declared` + an access policy), because that is what a receiver's `_meta`
   * always holds: `curator-meta-refresh` refuses to install a snapshot without
   * it. A test that wants the partial shape states it explicitly.
   */
  function agentWithMeta(
    meta: MetaFacts,
    findAgents: () => Promise<Array<{ agentAddress?: string; peerId: string }>> = async () => [],
    ownMeta: MetaFacts = meta,
  ) {
    return {
      getCgMeta: async () => projected(meta),
      getOwnCgMetaFacts: async () => projected({
        declared: true,
        accessPolicy: 'private',
        ...ownMeta,
      }),
      discovery: { findAgents },
    };
  }

  it('keeps the bootstrap hint when the real registry resolver is unavailable', async () => {
    const hints = new Map([[CG, HINT]]);
    const agent = agentWithMeta({ curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab' },
      async () => { throw new Error('registry unavailable'); });
    expect(await resolveCuratorSyncPeer(agent as never, hints, CG)).toEqual({ peerId: HINT, provenance: 'bootstrap-hint' });
    expect(hints.get(CG)).toBe(HINT);
  });

  it('prefers a declared curator over the bootstrap hint, and consumes the hint', async () => {
    // The ordinary case on a healthy network: the join approval came from the
    // curator, so both routes name the same peer. The declared route wins and
    // the hint is spent — but the result RANKS the walk, it does not end it.
    const hints = new Map([[CG, CURATOR]]);
    const agent = agentWithMeta({ curator: `did:dkg:agent:${CURATOR}` });

    const resolved = await resolveCuratorSyncPeer(agent as never, hints, CG);
    expect(resolved).toEqual({ peerId: CURATOR, provenance: 'projection' });
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
    expect(hints.has(CG)).toBe(false);
  });

  it('marks an echoed bootstrap hint as NOT authoritative', async () => {
    // With no curator in `_meta` the resolver echoes the join-approval hint.
    // That hint can be stale — peer ids are cryptographic identities, so a
    // curator that rotated its libp2p key leaves an ordinary member on the id
    // it still names — so it may rank the walk but must never end it.
    const hints = new Map([[CG, HINT]]);

    expect(await resolveCuratorSyncPeer(agentWithMeta({}) as never, hints, CG))
      .toEqual({ peerId: HINT, provenance: 'bootstrap-hint' });
    // A non-DKG curator DID is equally unresolvable.
    expect(await resolveCuratorSyncPeer(agentWithMeta({ curator: 'did:web:example' }) as never, hints, CG))
      .toEqual({ peerId: HINT, provenance: 'bootstrap-hint' });
    // …as is a wallet-address curator no registry can resolve.
    expect(await resolveCuratorSyncPeer(
      agentWithMeta({ curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab' }) as never,
      hints,
      CG,
    )).toEqual({ peerId: HINT, provenance: 'bootstrap-hint' });
    // The hint survives every fallback: it is still the best peer available.
    expect(hints.get(CG)).toBe(HINT);
  });

  it('reports no peer when neither route produced one', async () => {
    expect(await resolveCuratorSyncPeer(agentWithMeta({}) as never, new Map(), CG))
      .toEqual({ provenance: 'none' });
  });

  it('never lets a registry match be an authority, however unique it looks locally', async () => {
    // `findAgents()` queries the LOCAL Agent Registry only, so "one match" means
    // one match on THIS node — not that the wallet has a single registration on
    // the network. Local cardinality cannot establish a binding, so this route
    // ranks and never settles.
    const hints = new Map([[CG, HINT]]);
    const agent = agentWithMeta(
      { curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab' },
      async () => [{ agentAddress: '0x00000000000000000000000000000000000000AB', peerId: CURATOR }],
    );

    const resolved = await resolveCuratorSyncPeer(agent as never, hints, CG);
    expect(resolved.peerId).toBe(CURATOR);
    expect(resolved.provenance).toBe('registry');
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
  });

  it('resolves a wallet curator from a declared creator WITHOUT granting authority', async () => {
    // The graph's own `<cg>/_meta` declaring both the curator DID and the
    // creator peer is the strongest statement available locally — and it is
    // still not enough. Ordinary durable-meta catch-up admits descriptive rows
    // for the Context Graph's entity subject and writes them into that very
    // graph, so a contacted peer can supply these exact rows. Reading one graph
    // instead of the merged projection identifies the GRAPH, never the WRITER.
    const hints = new Map([[CG, HINT]]);
    const declared = {
      curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab',
      creator: `did:dkg:agent:${CURATOR}`,
    };
    const agent = agentWithMeta(declared, async () => {
      throw new Error('a declared creator must not need the registry');
    }, declared);

    const resolved = await resolveCuratorSyncPeer(agent as never, hints, CG);
    expect(resolved).toEqual({ peerId: CURATOR, provenance: 'projection' });
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
  });

  it('demotes a creator the MERGED projection supplied but the graph did not', async () => {
    // `getCgMeta()` unions `_meta` with AGENTS / `_catalog` / ONTOLOGY under
    // first-wins precedence and discards which graph supplied each fact. A
    // creator contributed by an AGENTS-only declaration therefore looks identical
    // to one the graph declared about itself — but only the latter may end the
    // walk. Here the projection offers a creator the graph's own `_meta` does not.
    const hints = new Map([[CG, HINT]]);
    const agent = agentWithMeta(
      {
        curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab',
        creator: `did:dkg:agent:${CURATOR}`,
      },
      async () => [],
      // The graph names the curator, but binds no creator peer itself.
      { curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab' },
    );

    const resolved = await resolveCuratorSyncPeer(agent as never, hints, CG);
    expect(resolved.peerId).toBe(CURATOR);
    expect(resolved.provenance).toBe('projection');
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
  });

  it('ranks but never settles a graph whose creator is not in its own _meta', async () => {
    // The public shape: the merged projection resolves a creator peer (from the
    // network-replicated ONTOLOGY graph), but the graph's own `_meta` declares
    // no creator. That peer is still the best one to walk FIRST — it is
    // returned as the resolved peer — but it may not end the walk on a claim
    // that the graph is empty. The fan-out reduction for this shape comes from
    // the peer's verified DATA narrowing the rest, which needs no trust; see
    // `preferredEvidence` in `catchup-runner-worker-impl.ts`.
    const agent = agentWithMeta(
      {
        curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab',
        creator: `did:dkg:agent:${CURATOR}`,
      },
      async () => {
        throw new Error('the registry fallback must not be reached here');
      },
      // The graph itself names the curator but binds no creator peer.
      { curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab' },
    );

    const resolved = await resolveCuratorSyncPeer(agent as never, new Map(), CG);
    expect(resolved.peerId).toBe(CURATOR);
    expect(resolved.provenance).toBe('projection');
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
  });

  it('refuses authority to a graph that never declared itself', async () => {
    // The reviewer's "identity-only partial own _meta": a couple of rows landed
    // in `<cg>/_meta` without the canonical definition. `_meta` accumulates from
    // several writers, so a curator row alone does not mean this node holds the
    // graph's definition — and two stray triples must not be able to end a walk.
    const declared = {
      curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab',
      creator: `did:dkg:agent:${CURATOR}`,
    };
    const agent = agentWithMeta(declared, async () => [], {
      ...declared,
      declared: false,
      accessPolicy: undefined,
    });

    const resolved = await resolveCuratorSyncPeer(agent as never, new Map(), CG);
    expect(resolved.peerId).toBe(CURATOR);
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
  });

  it('refuses authority when the graph declares two candidate creator peers', async () => {
    // `createContextGraph` calls this shape out directly — "stray creator/curator
    // triples (e.g. from a previous build that backfilled per node)" — and the
    // merged projection picks among creators in arbitrary order. Accepting
    // whichever one happens to match the candidate peer lets a stale member
    // speak for the graph.
    const agent = agentWithMeta(
      {
        curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab',
        creator: `did:dkg:agent:${CURATOR}`,
      },
      async () => {
        throw new Error('the registry fallback must not be reached here');
      },
      {
        curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab',
        creators: [`did:dkg:agent:${CURATOR}`, 'did:dkg:agent:12D3KooWStaleMember'],
      },
    );

    const resolved = await resolveCuratorSyncPeer(agent as never, new Map(), CG);
    expect(resolved.peerId).toBe(CURATOR);
    expect(resolved.provenance).toBe('projection');
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
  });

  it('refuses authority when the graph declares two different curators', async () => {
    const agent = agentWithMeta(
      { curator: `did:dkg:agent:${CURATOR}` },
      async () => [],
      {
        curator: `did:dkg:agent:${CURATOR}`,
        curators: [`did:dkg:agent:${CURATOR}`, 'did:dkg:agent:12D3KooWOtherCurator'],
      },
    );

    expect(authoritativeSyncPeerId(
      await resolveCuratorSyncPeer(agent as never, new Map(), CG),
    )).toBeUndefined();
  });

  it('demotes when the graph does not name that curator at all', async () => {
    // A curator the merged projection asserts but the graph never claimed.
    const agent = agentWithMeta(
      { curator: `did:dkg:agent:${CURATOR}` },
      async () => [],
      {},
    );

    const resolved = await resolveCuratorSyncPeer(agent as never, new Map(), CG);
    expect(resolved.peerId).toBe(CURATOR);
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
  });

  it('fails closed to ranking when the source-qualified read is unavailable', async () => {
    // A receiver without the reader, or one whose read throws, must never be
    // upgraded to authority.
    const noReader = {
      getCgMeta: async () => ({ curator: `did:dkg:agent:${CURATOR}`, curators: [], creators: [] }),
      discovery: { findAgents: async () => [] },
    };
    expect(authoritativeSyncPeerId(
      await resolveCuratorSyncPeer(noReader as never, new Map(), CG),
    )).toBeUndefined();

    const throwingReader = {
      ...noReader,
      getOwnCgMetaFacts: async () => { throw new Error('store unavailable'); },
    };
    expect(authoritativeSyncPeerId(
      await resolveCuratorSyncPeer(throwingReader as never, new Map(), CG),
    )).toBeUndefined();
  });

  it('will not make an AMBIGUOUS registry match an authority', async () => {
    // `findAgents()` returns whichever registrations exist for a wallet, and the
    // code has always documented the pick as arbitrary when there are several.
    // That was harmless while this only ranked the walk. It is not harmless now
    // that `'metadata'` means "may end the walk": an ordinary member sharing the
    // curator's wallet could answer with a clean subset and stop the walk before
    // the real curator is ever contacted.
    const hints = new Map([[CG, HINT]]);
    const agent = agentWithMeta(
      { curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab' },
      async () => [
        { agentAddress: '0x00000000000000000000000000000000000000AB', peerId: '12D3KooWMemberA' },
        { agentAddress: '0x00000000000000000000000000000000000000ab', peerId: '12D3KooWMemberB' },
      ],
    );

    const resolved = await resolveCuratorSyncPeer(agent as never, hints, CG);
    // It still RANKS the walk — an arbitrary co-registrant is a better first try
    // than nothing…
    expect(resolved.peerId).toBe('12D3KooWMemberA');
    expect(resolved.provenance).toBe('registry');
    // …but it can never END it.
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
  });

  it('grants authority to NO route, however well the graph declares itself', async () => {
    // The invariant, stated once over every shape that has ever been proposed
    // as sufficient. Each of these ranks the walk correctly; none may end it,
    // because none is attributable to a writer a peer cannot impersonate.
    //
    // If a future change introduces a real trust anchor — a curator-signed
    // snapshot, an on-chain curator→peer edge, or the locally persisted
    // join-approval record — this test is where the new positive case belongs,
    // NOT a relaxation of the shapes below.
    const declaredWallet = {
      curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab',
      creator: `did:dkg:agent:${CURATOR}`,
    };
    const shapes = [
      // A bare peer-id DID curator: the DID IS the peer, nothing to reconcile.
      agentWithMeta({ curator: `did:dkg:agent:${CURATOR}` }),
      // A wallet curator with the creator peer declared alongside it.
      agentWithMeta(declaredWallet, async () => [], declaredWallet),
      // The same, resolved through the local Agent Registry instead.
      agentWithMeta(
        { curator: 'did:dkg:agent:0x00000000000000000000000000000000000000ab' },
        async () => [{ agentAddress: '0x00000000000000000000000000000000000000AB', peerId: CURATOR }],
      ),
    ];

    for (const agent of shapes) {
      const resolved = await resolveCuratorSyncPeer(agent as never, new Map(), CG);
      expect(resolved.peerId).toBe(CURATOR);
      expect(resolved.provenance).not.toBe('metadata');
      expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
    }
  });

  it('answers ranking and authority from ONE resolution', async () => {
    // The catch-up boundary needs both notions, and resolving twice is not
    // free or even equivalent: each resolution reads `_meta` (and can drive the
    // registry fallback), and the resolver EVICTS the bootstrap hint once
    // metadata confirms a curator, so the second call runs against a different
    // map than the first.
    let metaReads = 0;
    // Production shape: the projection records the declared curator both as the
    // scalar and in the array, alongside the canonical definition facts.
    const declared = {
      declared: true,
      accessPolicy: 'private',
      curator: `did:dkg:agent:${CURATOR}`,
      curators: [`did:dkg:agent:${CURATOR}`],
      creators: [],
    };
    const agent = {
      preferredSyncPeers: new Map([[CG, CURATOR]]),
      getCgMeta: async () => {
        metaReads += 1;
        return declared;
      },
      // The graph declares this curator itself, so the binding is authoritative.
      getOwnCgMetaFacts: async () => declared,
      discovery: { findAgents: async () => [] },
    };

    const resolved = await LifecycleSyncMethods.prototype.resolveSyncPeerWithProvenance
      .call(agent as never, CG);

    expect(resolved).toEqual({ peerId: CURATOR, provenance: 'projection' });
    expect(metaReads).toBe(1);
    // Both narrow notions are derivable from it, matching the wrappers exactly.
    expect(resolved.peerId).toBe(CURATOR);
    expect(authoritativeSyncPeerId(resolved)).toBeUndefined();
    expect(authoritativeSyncPeerId({ peerId: CURATOR, provenance: 'bootstrap-hint' }))
      .toBeUndefined();
    expect(authoritativeSyncPeerId({ provenance: 'none' })).toBeUndefined();
  });

  it('ranks on any provenance and settles the walk on none', async () => {
    // The two lifecycle entry points, on their real prototypes: ranking takes
    // whatever peer is available; authority takes nothing at all.
    const confirmedCurator = {
      preferredSyncPeers: new Map([[CG, CURATOR]]),
      ...agentWithMeta({ curator: `did:dkg:agent:${CURATOR}` }),
    };
    const hintOnly = {
      preferredSyncPeers: new Map([[CG, HINT]]),
      ...agentWithMeta({}),
    };
    const rank = LifecycleSyncMethods.prototype.resolvePreferredSyncPeerId;
    const authority = LifecycleSyncMethods.prototype.resolveAuthoritativeSyncPeerId;

    expect(await rank.call(confirmedCurator as never, CG)).toBe(CURATOR);
    expect(await authority.call(confirmedCurator as never, CG)).toBeUndefined();

    expect(await rank.call(hintOnly as never, CG)).toBe(HINT);
    expect(await authority.call(hintOnly as never, CG)).toBeUndefined();

    // The curator's own node has nobody to rank first.
    expect(await rank.call({ ...confirmedCurator, peerId: CURATOR } as never, CG)).toBeUndefined();
    expect(await rank.call({ ...confirmedCurator, peerId: HINT } as never, CG)).toBe(CURATOR);
  });
});

describe('disabled recovery accounting at its lifecycle owner', () => {
  it('returns the complete empty result without starting recovery and does not share mutable round state', async () => {
    const start = vi.fn(() => { throw new Error('disabled recovery started'); });
    const agent = { config: { durableSyncEnabled: false }, log: { warn: vi.fn() }, createSwmTargetExecutorSessionV1: start };
    const first = await LifecycleSyncMethods.prototype.recoverContextGraphSwmFromPeer.call(agent as never, 'peer', 'graph');
    expect(first).toEqual({ replacedRoots: 0, replacedGraphs: 0, insertedDataQuads: 0, insertedMetaQuads: 0,
      droppedDataTriples: 0, readySnapshots: 0, totalSnapshots: 0, completed: true });
    Object.assign(first, { readySnapshots: 42 });
    const next = await LifecycleSyncMethods.prototype.recoverContextGraphSwmFromPeer.call(agent as never, 'peer', 'graph');
    expect(next).toEqual({ replacedRoots: 0, replacedGraphs: 0, insertedDataQuads: 0, insertedMetaQuads: 0,
      droppedDataTriples: 0, readySnapshots: 0, totalSnapshots: 0, completed: true });
    expect(next).not.toBe(first); expect(start).not.toHaveBeenCalled();
  });
});
