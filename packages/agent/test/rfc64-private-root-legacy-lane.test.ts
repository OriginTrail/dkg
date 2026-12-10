// SPDX-License-Identifier: Apache-2.0
//
// #2858: a private graph's root-scope SWM keeps the legacy member lane while
// its RFC-64 authority is not active. RFC-64 closed that lane for every
// catalog-mode graph, and on a node without private catalog authority the
// replacement never activates, so members lost the curator's root writes and
// every later update. Public graphs, explicit RFC-64 selections and an active
// RFC-64 authority keep their RFC-64 behaviour.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphDataUri } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';
import { encodeRootlessWorkspaceRequest, rootlessSharedMemoryGraphFromWire } from
  '../../publisher/test/_helpers/rootless-workspace.js';

const PRIVATE_CG = 'rfc64-private-root-legacy-lane';
const PEER = '12D3KooWRfc64PrivateRootLanePeer';

type TransportState = 'catalog-blocked' | 'catalog-active';

interface Internals {
  config: DKGAgent['config'];
  wireIdToLocalCgId: Map<string, string>;
  contextGraphNameCommitment(contextGraphId: string): string;
  rfc64LegacySwmGossipAllowedForContextGraph(contextGraphId: string): boolean;
  rfc64PrivateRootSwmOnLegacyLaneV1(contextGraphId: string): Promise<boolean>;
  resolvePrivateRootSwmLegacyLaneV1(contextGraphId: string): Promise<import("../src/swm-read-admission.js").PrivateRootLegacyLaneAdmission>;
  getCgMeta(contextGraphId: string): Promise<Record<string, unknown>>;
  getOwnCgMetaFacts(contextGraphId: string): Promise<Record<string, unknown>>;
  listLocalAgents(): Array<{ agentAddress: string }>;
  defaultAgentAddress?: string;
  resolveRfc64CatalogReceiverAuthorityV1(contextGraphId: string): unknown;
  resolveRfc64AcceptedCompatibilityAuthorityV1(contextGraphId: string): unknown;
  resolveAcceptedRfc64SharedMemoryAuthorityV1(contextGraphId: string): 'allowed' | 'denied' | 'pending' | 'legacy';
  getExplicitAccessPolicy(contextGraphId: string): Promise<'private' | 'public' | null>;
  resolveSwmTransportAuthority(contextGraphId: string, options: unknown): Promise<unknown>;
  resolveMetadataConfirmation(contextGraphId: string): Promise<import("../src/context-graph-meta-confirmation.js").ContextGraphMetadataConfirmation>;
  resolveContextGraphReadAuthority(contextGraphId: string, options: unknown): Promise<import("../src/context-graph-read-authority.js").ContextGraphReadAuthorityDecision>;
  canUseSharedMemoryForContextGraph(contextGraphId: string): Promise<boolean>;
  createSwmTargetExecutorSessionV1(): unknown;
  runContextGraphSyncWithBackpressure(...args: unknown[]): Promise<unknown>;
  recoverContextGraphSwmFromPeer(peerId: string, contextGraphId: string): Promise<unknown>;
  getOrCreateSharedMemoryHandler(): {
    handle(data: Uint8Array, from: string): Promise<{ applied: boolean; reason?: string }>;
  };
  store: { hasGraph(graph: string): Promise<boolean> };
}

function receiverAuthority(state: TransportState) {
  return {
    contextGraphId: PRIVATE_CG,
    selected: false,
    eligible: true,
    active: state === 'catalog-active',
    mode: 'catalog',
    killSwitchActive: false,
    legacySyncAllowed: false,
    track2Enabled: true,
    authoringAllowed: true,
    reconciliationLane: 'catalog-apply',
  };
}

describe('private root SWM on the legacy member lane (#2858)', () => {
  let agent: DKGAgent;
  let internals: Internals;
  let defaultPlan: DKGAgent['config']['rfc64CatalogExecutionPlan'];

  beforeAll(async () => {
    agent = await DKGAgent.create({
      name: 'Rfc64PrivateRootLegacyLane',
      chainAdapter: new MockChainAdapter(),
    });
    internals = agent as unknown as Internals;
    defaultPlan = internals.config.rfc64CatalogExecutionPlan;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    internals.config.rfc64CatalogExecutionPlan = defaultPlan;
  });

  afterAll(async () => {
    try { await agent.stop(); } catch { /* not started */ }
  });

  const LOCAL = '0x1111111111111111111111111111111111111111';
  const OTHER = '0x2222222222222222222222222222222222222222';

  function meta(overrides: Record<string, unknown> = {}) {
    return {
      accessPolicy: 'private',
      allowedAgents: [OTHER, LOCAL],
      participantAgents: [],
      curators: [],
      creators: [],
      revokedAgents: [],
      participantIdentityIds: [],
      ...overrides,
    };
  }

  function stubAuthority(options: {
    legacyAllowed?: boolean;
    state?: TransportState;
    meta?: Record<string, unknown>;
    ownMeta?: Record<string, unknown>;
  }) {
    vi.spyOn(internals, 'rfc64LegacySwmGossipAllowedForContextGraph')
      .mockReturnValue(options.legacyAllowed ?? false);
    vi.spyOn(internals, 'resolveRfc64AcceptedCompatibilityAuthorityV1').mockReturnValue(null);
    vi.spyOn(internals, 'resolveRfc64CatalogReceiverAuthorityV1')
      .mockReturnValue(receiverAuthority(options.state ?? 'catalog-blocked'));
    vi.spyOn(internals, 'getCgMeta').mockResolvedValue(options.meta ?? meta());
    vi.spyOn(internals, 'getOwnCgMetaFacts').mockResolvedValue(options.ownMeta ?? options.meta ?? meta());
    vi.spyOn(internals, 'listLocalAgents').mockReturnValue([{ agentAddress: LOCAL }]);
    return {
      transport: vi.spyOn(internals, 'resolveSwmTransportAuthority'),
    };
  }

  it.each([
    ['an allowlisted member of a private graph whose RFC-64 authority is blocked', {}, true],
    ['a participant member', { meta: meta({ allowedAgents: [], participantAgents: [LOCAL] }) }, true],
    ['the curator named by DID', {
      meta: meta({ allowedAgents: [OTHER], curators: [`did:dkg:agent:${LOCAL.toUpperCase().replace('0X', '0x')}`] }),
    }, true],
    ['a revoked member', { meta: meta({ revokedAgents: [LOCAL] }) }, false],
    // The merged projection also holds replicated ONTOLOGY and AGENTS facts;
    // only the graph's own `_meta` decides.
    ['a member only by merged third-party facts', {
      meta: meta(),
      ownMeta: meta({ allowedAgents: [OTHER] }),
    }, false],
    ['a node named only by an unrelated identifier ending in its address', {
      meta: meta({ allowedAgents: [`did:other:${LOCAL}`] }),
    }, false],
    ['a node that is not a member', { meta: meta({ allowedAgents: [OTHER] }) }, false],
    ['a graph declared public', { meta: meta({ accessPolicy: 'public' }) }, false],
    ['a graph with no explicit policy', { meta: meta({ accessPolicy: undefined }) }, false],
    ['a member whose RFC-64 authority is active on a node without private authority', {
      state: 'catalog-active',
    }, true],
    ['a node where legacy SWM is already allowed', { legacyAllowed: true }, false],
  ] as const)('decides the lane for %s', async (_label, options, expected) => {
    const reads = stubAuthority(options as never);
    await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG)).resolves.toBe(expected);
    // No chain read: membership comes from the node's own metadata.
    expect(reads.transport).not.toHaveBeenCalled();
  });

  it('reads the graph\'s own metadata only after the cached projection shows membership', async () => {
    stubAuthority({ meta: meta({ accessPolicy: 'public' }) });
    await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG)).resolves.toBe(false);
    expect(internals.getOwnCgMetaFacts).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    stubAuthority({});
    await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG)).resolves.toBe(true);
    expect(internals.getOwnCgMetaFacts).toHaveBeenCalledWith(PRIVATE_CG, {});
  });

  // The membership reads await the store, and RFC-64 authority can change
  // meanwhile; the decision must follow the authority current when they resolve.
  it.each([
    ['activates on a node with private access-policy authority', () => {
      internals.config.rfc64CatalogAccessPolicyAuthority = { localAgentAddress: LOCAL } as never;
      vi.mocked(internals.resolveRfc64CatalogReceiverAuthorityV1)
        .mockReturnValue(receiverAuthority('catalog-active'));
    }],
    ['is accepted as a compatibility authority', () => {
      vi.mocked(internals.resolveRfc64AcceptedCompatibilityAuthorityV1).mockReturnValue({});
    }],
    ['reopens legacy SWM for the graph', () => {
      vi.mocked(internals.rfc64LegacySwmGossipAllowedForContextGraph).mockReturnValue(true);
    }],
  ] as const)('returns false when the graph\'s RFC-64 authority %s during the membership reads', async (
    _label,
    change,
  ) => {
    stubAuthority({});
    let resolveOwnMeta!: (value: Record<string, unknown>) => void;
    vi.mocked(internals.getOwnCgMetaFacts).mockReturnValue(new Promise((resolve) => {
      resolveOwnMeta = resolve;
    }));
    const configured = internals.config.rfc64CatalogAccessPolicyAuthority;
    try {
      const decision = internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG);
      await vi.waitFor(() => expect(internals.getOwnCgMetaFacts).toHaveBeenCalled());
      change();
      resolveOwnMeta(meta());
      await expect(decision).resolves.toBe(false);
    } finally {
      internals.config.rfc64CatalogAccessPolicyAuthority = configured;
    }
  });

  it('leaves an active RFC-64 authority to deliver on a node with private access-policy authority', async () => {
    stubAuthority({ state: 'catalog-active' });
    const configured = internals.config.rfc64CatalogAccessPolicyAuthority;
    internals.config.rfc64CatalogAccessPolicyAuthority = { localAgentAddress: LOCAL } as never;
    try {
      await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG)).resolves.toBe(false);
      expect(internals.getCgMeta).not.toHaveBeenCalled();
    } finally {
      internals.config.rfc64CatalogAccessPolicyAuthority = configured;
    }
    // A blocked authority keeps the member lane even there: nothing else delivers.
    vi.mocked(internals.resolveRfc64CatalogReceiverAuthorityV1)
      .mockReturnValue(receiverAuthority('catalog-blocked'));
    internals.config.rfc64CatalogAccessPolicyAuthority = { localAgentAddress: LOCAL } as never;
    try {
      await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG)).resolves.toBe(true);
    } finally {
      internals.config.rfc64CatalogAccessPolicyAuthority = configured;
    }
  });

  it('leaves explicitly selected and accepted RFC-64 graphs on RFC-64', async () => {
    stubAuthority({});
    internals.config.rfc64CatalogExecutionPlan = {
      ...defaultPlan,
      selectedAuthority: {
        [PRIVATE_CG]: receiverAuthority('catalog-blocked'),
      } as never,
    };
    await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG)).resolves.toBe(false);
    internals.config.rfc64CatalogExecutionPlan = defaultPlan;

    const bootstrap = internals.config.rfc64CatalogBootstrap;
    internals.config.rfc64CatalogBootstrap = {
      acceptedPolicies: [{ policyEnvelope: { payload: { contextGraphId: PRIVATE_CG } } }],
    } as never;
    try {
      await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG)).resolves.toBe(false);
    } finally {
      internals.config.rfc64CatalogBootstrap = bootstrap;
    }

    vi.mocked(internals.resolveRfc64AcceptedCompatibilityAuthorityV1)
      .mockReturnValue(receiverAuthority('catalog-blocked'));
    await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG)).resolves.toBe(false);
    expect(internals.getCgMeta).not.toHaveBeenCalled();
  });

  it('maps a bound wire id to its graph and refuses an unbound one', async () => {
    stubAuthority({});
    const wire = internals.contextGraphNameCommitment(PRIVATE_CG);
    internals.wireIdToLocalCgId.delete(wire);
    await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(wire)).resolves.toBe(false);
    internals.wireIdToLocalCgId.set(wire, PRIVATE_CG);
    try {
      await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(wire)).resolves.toBe(true);
      expect(internals.getCgMeta).toHaveBeenCalledWith(PRIVATE_CG, {});
    } finally {
      internals.wireIdToLocalCgId.delete(wire);
    }
  });

  it('wires the member lane into the SHARE apply gate for root scope only', async () => {
    const handler = internals.getOrCreateSharedMemoryHandler();
    const gate = handler as unknown as {
      legacyApplyAllowedOracle(contextGraphId: string, subGraphName: string | null): boolean | Promise<boolean>;
    };
    const wire = internals.contextGraphNameCommitment(PRIVATE_CG);
    internals.wireIdToLocalCgId.set(wire, PRIVATE_CG);
    const share = (index: number) => encodeRootlessWorkspaceRequest({
      contextGraphId: wire,
      nquads: new TextEncoder().encode(
        `<urn:test:private-root-lane:${index}> <http://schema.org/name> "Root write" `
          + `<${contextGraphDataUri(wire)}> .`,
      ),
      publisherPeerId: PEER,
      shareOperationId: `private-root-lane-${index}`,
      timestampMs: Date.now(),
    });
    try {
      // The handler applies a signed, encrypted member share once this gate
      // admits it (workspace-handler-private-root-legacy-lane.test.ts in the
      // publisher); the member's own checks still run after it.
      stubAuthority({});
      await expect(Promise.resolve(gate.legacyApplyAllowedOracle(wire, null))).resolves.toBe(true);

      vi.restoreAllMocks();
      stubAuthority({ meta: meta({ accessPolicy: 'public' }) });
      await expect(Promise.resolve(gate.legacyApplyAllowedOracle(wire, null))).resolves.toBe(false);
      const publicShare = share(1);
      await expect(handler.handle(publicShare, PEER)).resolves.toMatchObject({
        applied: false,
        reason: expect.stringContaining('not authoritative'),
      });
      await expect(internals.store.hasGraph(rootlessSharedMemoryGraphFromWire(publicShare)))
        .resolves.toBe(false);
    } finally {
      internals.wireIdToLocalCgId.delete(wire);
    }
  });

  it('admits SWM for a member of a blocked private graph through the legacy checks', async () => {
    vi.spyOn(internals, 'resolveAcceptedRfc64SharedMemoryAuthorityV1').mockReturnValue('denied');
    const lane = vi.spyOn(internals, 'resolvePrivateRootSwmLegacyLaneV1').mockResolvedValue({ outcome: 'allowed' });
    vi.spyOn(internals, 'resolveMetadataConfirmation').mockResolvedValue({ outcome: 'confirmed' });
    const canRead = vi.spyOn(internals, 'resolveContextGraphReadAuthority').mockResolvedValue({ outcome: 'allowed', grantScope: 'caller', source: 'registered-chain', reason: 'private-roster', metadataBootstrap: 'forbidden' });
    await expect(internals.canUseSharedMemoryForContextGraph(PRIVATE_CG)).resolves.toBe(true);
    expect(canRead).toHaveBeenCalledTimes(1);

    // A non-member still fails the legacy read check.
    canRead.mockResolvedValue({ outcome: 'denied', source: 'registered-chain', reason: 'private-roster', metadataBootstrap: 'forbidden' });
    await expect(internals.canUseSharedMemoryForContextGraph(PRIVATE_CG)).resolves.toBe(false);

    // A refusal that is not a blocked private graph stands without a read.
    lane.mockResolvedValue({ outcome: 'denied' });
    canRead.mockClear();
    await expect(internals.canUseSharedMemoryForContextGraph(PRIVATE_CG)).resolves.toBe(false);
    expect(canRead).not.toHaveBeenCalled();

    // An accepted RFC-64 admission needs neither.
    vi.mocked(internals.resolveAcceptedRfc64SharedMemoryAuthorityV1).mockReturnValue('allowed');
    lane.mockClear();
    await expect(internals.canUseSharedMemoryForContextGraph(PRIVATE_CG)).resolves.toBe(true);
    expect(lane).not.toHaveBeenCalled();
  });

  it.each([
    ['legacy', { legacyAllowed: true }, true],
    ['member-root-fallback', {}, true],
    ['blocked', { meta: meta({ allowedAgents: [OTHER] }) }, false],
    ['catalog-active', { state: 'catalog-active', meta: meta({ allowedAgents: [OTHER] }) }, false],
  ] as const)('uses the same %s decision for ordinary on-connect recovery and apply', async (_kind, setup, includeRootScope) => {
    const reads = stubAuthority(setup as never);
    const host = agent as unknown as { canApplyLegacySharedMemoryForScopeV1(id: string): Promise<boolean>; canUseLegacySharedMemorySyncForContextGraphV1(id: string): Promise<boolean> };
    await expect(host.canApplyLegacySharedMemoryForScopeV1(PRIVATE_CG)).resolves.toBe(includeRootScope);
    await expect(host.canUseLegacySharedMemorySyncForContextGraphV1(PRIVATE_CG)).resolves.toBe(includeRootScope);
    const handler = internals.getOrCreateSharedMemoryHandler() as unknown as { legacyApplyAllowedOracle(id: string, scope: null): Promise<boolean> };
    await expect(handler.legacyApplyAllowedOracle(PRIVATE_CG, null)).resolves.toBe(includeRootScope);
    const recoverPrivateTarget = vi.fn(async (_input: { includeRootScope: boolean }) => ({
      insertedDataQuads: 0, insertedMetaQuads: 0, droppedDataTriples: 0, completed: true,
    }));
    vi.spyOn(internals, 'createSwmTargetExecutorSessionV1').mockReturnValue({ recoverPrivateTarget });
    vi.spyOn(internals, 'runContextGraphSyncWithBackpressure').mockImplementation(async (...args: unknown[]) => (args[4] as () => Promise<unknown>)());
    const execution = await agent.syncSharedMemoryFromPeerDetailedExecution(PEER, [PRIVATE_CG], {
      sharedMemorySyncPlan: { targets: [{ contextGraphId: PRIVATE_CG, lane: 'ordinary-private' }] },
    });
    expect(execution.kind).toBe('ordinary-shared-memory');
    expect(execution.shared.failedPeers).toBe(0);
    expect(recoverPrivateTarget).toHaveBeenCalledOnce();
    expect(recoverPrivateTarget.mock.calls[0][0]).toMatchObject({ includeRootScope });
    expect(reads.transport).not.toHaveBeenCalled();
  });

  it.each([false, true])('normalizes DID members across consumers (bare alias present=%s)', async aliasPresent => {
    const DID = `did:dkg:agent:${LOCAL}`;
    stubAuthority({ meta: meta({ allowedAgents: aliasPresent ? [DID, LOCAL] : [DID], participantAgents: [OTHER], revokedAgents: [`did:dkg:agent:${OTHER}`] }) });
    const host = agent as unknown as {
      getLocalMetadataMemberRecoveryGate(id: string): Promise<string[]>;
      getPrivateContextGraphParticipants(id: string): Promise<string[]>;
      getContextGraphParticipantAgentAddresses(id: string): Promise<string[]>;
      curatorDidMatchesChecksumAgent(value: string, address: string): boolean;
    };
    await expect(internals.rfc64PrivateRootSwmOnLegacyLaneV1(PRIVATE_CG)).resolves.toBe(true);
    await expect(host.getLocalMetadataMemberRecoveryGate(PRIVATE_CG)).resolves.toEqual([LOCAL]);
    await expect(host.getPrivateContextGraphParticipants(PRIVATE_CG)).resolves.toEqual([LOCAL]);
    await expect(host.getContextGraphParticipantAgentAddresses(PRIVATE_CG)).resolves.toEqual([LOCAL]);
    expect(host.curatorDidMatchesChecksumAgent(LOCAL, LOCAL)).toBe(true);
    expect(host.curatorDidMatchesChecksumAgent(DID, LOCAL)).toBe(true);
  });

  it.each(['bare-first', 'DID-only', 'checksum-first', 'foreign-then-bare', 'foreign-then-mixed-DID'] as const)('preserves invite and rename authorization for %s curator metadata', async spelling => {
    const wallet = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
    const checksum = '0x' + wallet.slice(2).toUpperCase();
    const did = `did:dkg:agent:${wallet}`;
    const curators = spelling === 'bare-first' ? [wallet, did]
      : spelling === 'DID-only' ? [did]
      : spelling === 'foreign-then-bare' ? [`did:dkg:agent:${OTHER}`, wallet]
      : spelling === 'foreign-then-mixed-DID' ? [`did:dkg:agent:${OTHER}`, `did:dkg:agent:${checksum}`]
      : [`did:dkg:agent:${checksum}`, did];
    stubAuthority({ meta: meta({ curators }) });
    const before = internals.defaultAgentAddress; internals.defaultAgentAddress = wallet;
    vi.spyOn(agent, 'peerId', 'get').mockReturnValue('12D3KooWGNPd8FXsAzBt4iK8UiF4znPKnCEvA459JiQpB5BfM5hU');
    vi.spyOn(agent, 'contextGraphExists').mockResolvedValue(true);
    vi.spyOn(agent, 'getContextGraphAllowedPeers').mockResolvedValue([agent.peerId]);
    vi.spyOn(agent, 'isPrivateContextGraph').mockResolvedValue(false);
    try {
      expect(await agent.getContextGraphCurator(PRIVATE_CG)).toBe(curators[spelling.startsWith('foreign-') ? 1 : 0]);
      await expect(agent.inviteToContextGraph(PRIVATE_CG, agent.peerId, wallet)).resolves.toBeUndefined();
      await expect(agent.renameContextGraph(PRIVATE_CG, 'Mixed curator aliases', wallet)).resolves.toBeUndefined();
      await expect(agent.renameContextGraph(PRIVATE_CG, 'Node owner')).resolves.toBeUndefined();
      await expect(agent.inviteToContextGraph(PRIVATE_CG, agent.peerId, OTHER)).rejects.toThrow('Only the context graph creator');
      await expect(agent.renameContextGraph(PRIVATE_CG, 'Not owned', OTHER)).rejects.toThrow('Only the context graph creator');
      expect(agent.isCallerOrNodeOwner(`did:dkg:agent:${agent.peerId}`)).toBe(true);
      expect(agent.isCallerOrNodeOwner(`did:dkg:agent:${agent.peerId.toLowerCase()}`)).toBe(false);
    } finally { internals.defaultAgentAddress = before; }
  });

  it('rechecks authority after an admitted membership result resumes at the scope boundary', async () => {
    stubAuthority({});
    vi.spyOn(internals, 'resolvePrivateRootSwmLegacyLaneV1').mockImplementation(async () => {
      vi.mocked(internals.resolveRfc64AcceptedCompatibilityAuthorityV1).mockReturnValue({});
      return { outcome: 'allowed' };
    });
    await expect(agent.canApplyLegacySharedMemoryForScopeV1(PRIVATE_CG)).resolves.toBe(false);
  });

  it.each([
    [false, true, true],
    [false, false, false],
    [true, false, true],
  ])('recovers the root scope of a blocked private graph: legacy=%s lane=%s', async (
    legacySwmAllowed,
    onLane,
    rootScope,
  ) => {
    vi.spyOn(internals, 'resolveRfc64CatalogReceiverAuthorityV1')
      .mockReturnValue(receiverAuthority('catalog-blocked'));
    vi.spyOn(internals, 'rfc64LegacySwmGossipAllowedForContextGraph')
      .mockReturnValue(legacySwmAllowed);
    vi.spyOn(internals, 'resolvePrivateRootSwmLegacyLaneV1').mockResolvedValue({ outcome: onLane ? 'allowed' : 'denied' });
    const recoverPrivateTarget = vi.fn(async (_input: { includeRootScope: boolean }) => ({}));
    vi.spyOn(internals, 'createSwmTargetExecutorSessionV1')
      .mockReturnValue({ recoverPrivateTarget });
    vi.spyOn(internals, 'runContextGraphSyncWithBackpressure').mockImplementation(
      async (...args: unknown[]) => (args[4] as () => Promise<unknown>)(),
    );

    await internals.recoverContextGraphSwmFromPeer(PEER, PRIVATE_CG);

    expect(recoverPrivateTarget).toHaveBeenCalledTimes(1);
    expect(recoverPrivateTarget.mock.calls[0]![0]).toMatchObject({ includeRootScope: rootScope });
  });
});
