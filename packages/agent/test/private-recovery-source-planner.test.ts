import { describe, expect, it, vi } from 'vitest';
import {
  formatPrivateRecoverySkip,
  planPrivateRecoverySource,
  privateRecoveryNotAsked,
  type PrivateRecoverySkipDecision,
} from '../src/sync/private-recovery-source-planner.js';

const CURATOR = '0x1111111111111111111111111111111111111111';
const STRUCTURAL_CG = `${CURATOR}/private-cg`;
const REMOTE_PEER = '12D3KooWRemoteCurator';

function input(overrides: Partial<Parameters<typeof planPrivateRecoverySource>[0]> = {}) {
  return {
    contextGraphId: STRUCTURAL_CG,
    remotePeerId: REMOTE_PEER,
    completeProviderSelected: false,
    localAgentAddresses: [] as string[],
    localPeerId: '12D3KooWLocalPeer',
    isLegacyLocalCurator: vi.fn(async () => false),
    resolveStructuralCuratorPeers: vi.fn(async () => [REMOTE_PEER]),
    resolveLegacyCuratorPeer: vi.fn(async () => REMOTE_PEER),
    ...overrides,
  };
}

describe('private recovery source planner', () => {
  it('prohibits local-curator recovery before considering a provider pin', async () => {
    const resolveStructuralCuratorPeers = vi.fn(async () => [REMOTE_PEER]);

    await expect(planPrivateRecoverySource(input({
      completeProviderSelected: true,
      localAgentAddresses: [CURATOR],
      resolveStructuralCuratorPeers,
    }))).resolves.toMatchObject({
      kind: 'skip',
      reason: 'local-curator',
      authority: 'structural',
    });
    expect(resolveStructuralCuratorPeers).not.toHaveBeenCalled();
  });

  it('uses a pinned complete provider without curator discovery', async () => {
    const resolveStructuralCuratorPeers = vi.fn(async () => []);

    await expect(planPrivateRecoverySource(input({
      completeProviderSelected: true,
      resolveStructuralCuratorPeers,
    }))).resolves.toEqual({
      kind: 'recover',
      source: 'rfc64-complete-provider',
      curatorPeerId: REMOTE_PEER,
    });
    expect(resolveStructuralCuratorPeers).not.toHaveBeenCalled();
  });

  it('accepts a connecting peer found through structural curator discovery', async () => {
    await expect(planPrivateRecoverySource(input())).resolves.toEqual({
      kind: 'recover',
      source: 'structural-curator',
      curatorPeerId: REMOTE_PEER,
    });
  });

  it('falls back to legacy curator discovery for non-wallet-scoped graphs', async () => {
    const resolveLegacyCuratorPeer = vi.fn(async () => REMOTE_PEER);

    await expect(planPrivateRecoverySource(input({
      contextGraphId: 'legacy-private-cg',
      resolveLegacyCuratorPeer,
    }))).resolves.toEqual({
      kind: 'recover',
      source: 'legacy-curator',
      curatorPeerId: REMOTE_PEER,
    });
    expect(resolveLegacyCuratorPeer).toHaveBeenCalledOnce();
  });

  it('rejects an unrelated peer after structural curator discovery', async () => {
    await expect(planPrivateRecoverySource(input({
      remotePeerId: '12D3KooWUnrelatedPeer',
      resolveStructuralCuratorPeers: vi.fn(async () => [REMOTE_PEER]),
    }))).resolves.toEqual({
      kind: 'skip',
      reason: 'peer-not-curator',
      authority: 'structural',
      structuralAgent: CURATOR,
      curatorPeerIds: [REMOTE_PEER],
    });
  });

  it('rejects an unrelated peer after legacy curator discovery', async () => {
    await expect(planPrivateRecoverySource(input({
      contextGraphId: 'legacy-private-cg',
      remotePeerId: '12D3KooWUnrelatedPeer',
      resolveLegacyCuratorPeer: vi.fn(async () => REMOTE_PEER),
    }))).resolves.toEqual({
      kind: 'skip',
      reason: 'peer-not-curator',
      authority: 'legacy',
      curatorPeerId: REMOTE_PEER,
    });
  });

  it('distinguishes unresolved structural curator authority', async () => {
    await expect(planPrivateRecoverySource(input({
      resolveStructuralCuratorPeers: vi.fn(async () => []),
    }))).resolves.toEqual({
      kind: 'skip',
      reason: 'curator-unresolved',
      authority: 'structural',
      structuralAgent: CURATOR,
    });
  });

  it.each([
    ['is not the owner\'s when this node knows another peer as the owner\'s', '12D3KooWUnrelatedPeer', REMOTE_PEER,
      /connecting peer 12D3KooWUnre is not the owner's \(12D3KooWRemo\)$/, /this peer is not the private graph's owner$/],
    ['is not told apart while no peer is known as the owner\'s', '12D3KooWUnrelatedPeer', undefined,
      /peer not resolved yet$/, /does not know the peer of the private graph's owner yet$/],
    ['is not pulled from because it is the known one', REMOTE_PEER, REMOTE_PEER,
      /peer not resolved yet$/, /does not know the peer of the private graph's owner yet$/],
  ])('without a phonebook entry, a peer %s', async (_what, remotePeerId, known, log, notAsked) => {
    const decision = await planPrivateRecoverySource(input({
      remotePeerId,
      resolveStructuralCuratorPeers: vi.fn(async () => []),
      namedOwnerPeer: async () => known,
    }));
    expect(decision.kind).toBe('skip');
    const skip = decision as PrivateRecoverySkipDecision;
    expect(formatPrivateRecoverySkip(skip, STRUCTURAL_CG, remotePeerId).message).toMatch(log);
    expect(privateRecoveryNotAsked(skip)).toMatch(notAsked);
  });

  it('distinguishes unresolved legacy curator authority', async () => {
    await expect(planPrivateRecoverySource(input({
      contextGraphId: 'legacy-private-cg',
      resolveLegacyCuratorPeer: vi.fn(async () => null),
    }))).resolves.toEqual({
      kind: 'skip',
      reason: 'curator-unresolved',
      authority: 'legacy',
    });
  });
});
