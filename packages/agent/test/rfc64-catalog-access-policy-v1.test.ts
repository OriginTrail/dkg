// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTEXT_GRAPH_POLICY_OBJECT_TYPE_V1,
  CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1,
  computeContextGraphPolicyObjectDigestV1,
  type ContextGraphIdV1,
  type ContextGraphPolicyV1,
  type Digest32V1,
  type EvmAddressV1,
  type MemberRosterV1,
  type UnsignedControlEnvelopeV1,
} from '@origintrail-official/dkg-core';

import {
  Rfc64CatalogAccessPolicyRegistryV1,
  assertAcceptedRfc64CatalogAuthorMembershipV1,
  assertAcceptedRfc64CatalogPolicyRosterV1,
  rfc64CatalogAuthorityDirectionV1,
  resolveRfc64CatalogAuthorizationRosterV1,
  withRfc64CatalogAccessAuthorizationScopeV1,
  type Rfc64CatalogAuthorityOperationV1,
  type Rfc64CatalogLocalAuthorizationScopeV1,
  type Rfc64CatalogAccessOperationV1,
} from '../src/rfc64/catalog-access-policy-v1.js';
import { withCatalogExchange } from '../src/internal/catalog-exchange.js';
import { withCurrentRfc64CatalogPolicyV1 } from
  '../src/rfc64/catalog-transport-authorization-v1.js';

const OWNER = '0x1111111111111111111111111111111111111111' as EvmAddressV1;
const LOCAL = '0x2222222222222222222222222222222222222222' as EvmAddressV1;
const LOCAL_OTHER = '0x2222222222222222222222222222222222222223' as EvmAddressV1;
const REMOTE = '0x3333333333333333333333333333333333333333' as EvmAddressV1;
const OUTSIDER = '0x4444444444444444444444444444444444444444' as EvmAddressV1;
const CURATOR = '0x5555555555555555555555555555555555555555' as EvmAddressV1;
const NETWORK = 'otp:20430' as const;
const CG = '0x1111111111111111111111111111111111111111/v2-policy' as const;
const CG_OTHER = '0x1111111111111111111111111111111111111111/v2-policy-other' as const;

const OPERATIONS: readonly Rfc64CatalogAccessOperationV1[] = Object.freeze([
  'announce-outbound',
  'announce-inbound',
  'head-replay-outbound',
  'head-replay-inbound',
  'fetch-outbound',
  'fetch-inbound',
  'catalog-object-fetch-outbound',
  'catalog-object-fetch-inbound',
  'ka-bundle-fetch-outbound',
  'ka-bundle-fetch-inbound',
]);

function policy(
  accessPolicy: 0 | 1,
  publishPolicy: 0 | 1,
  contextGraphId: ContextGraphIdV1 = CG,
): ContextGraphPolicyV1 {
  return {
    networkId: NETWORK,
    contextGraphId,
    governanceChainId: null,
    governanceContractAddress: null,
    ownershipTransitionDigest: null,
    era: '0',
    version: '0',
    previousPolicyDigest: null,
    accessPolicy,
    publishPolicy,
    publishAuthority: publishPolicy === 0 ? CURATOR : null,
    publishAuthorityAccountId: '0',
    projectionId: CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1,
    administrativeDelegationDigest: null,
    source: {
      kind: 'owner-signed-unregistered',
      ownerAddress: OWNER,
      ownerAuthorityEra: '0',
    },
    effectiveAt: '0',
    issuedAt: '0',
  };
}

function digestFor(input: ContextGraphPolicyV1): Digest32V1 {
  return computeContextGraphPolicyObjectDigestV1({
    issuer: OWNER,
    objectType: CONTEXT_GRAPH_POLICY_OBJECT_TYPE_V1,
    payload: input,
    signatureEvidence: { kind: 'none' },
    signatureSuite: 'eip191-personal-sign-digest-v1',
  } as unknown as UnsignedControlEnvelopeV1);
}

function roster(
  policyDigest: Digest32V1,
  options: {
    contextGraphId?: ContextGraphIdV1;
    localAgentAddress?: EvmAddressV1;
    localProvider?: boolean;
    remoteProvider?: boolean;
  } = {},
): MemberRosterV1 {
  return {
    networkId: NETWORK,
    contextGraphId: options.contextGraphId ?? CG,
    ownershipTransitionDigest: null,
    era: '0',
    version: '0',
    previousRosterDigest: null,
    policyDigest,
    administrativeDelegationDigest: null,
    members: [
      {
        agentAddress: options.localAgentAddress ?? LOCAL,
        roles: options.localProvider === false ? ['holder'] : ['holder', 'provider'],
      },
      {
        agentAddress: REMOTE,
        roles: options.remoteProvider === false ? ['holder'] : ['holder', 'provider'],
      },
    ],
    issuedAt: '0',
  };
}

function registry(
  remoteAddress: EvmAddressV1 | null = REMOTE,
): Rfc64CatalogAccessPolicyRegistryV1 {
  return new Rfc64CatalogAccessPolicyRegistryV1({
    localAgentAddress: LOCAL,
    resolveRemoteAgentAddress: async () => remoteAddress,
  });
}

function authInput(
  operation: Rfc64CatalogAccessOperationV1,
  policyDigest: Digest32V1,
  contextGraphId: ContextGraphIdV1 = CG,
) {
  return {
    operation,
    remotePeerId: '12D3KooRemote',
    networkId: NETWORK,
    contextGraphId,
    policyDigest,
  } as const;
}

describe('RFC-64 D26 catalog access authorization', () => {
  it('uses a live roster once, then only an exact-CG operation scope', async () => {
    const liveRoster = vi.fn(async () => [LOCAL] as const);
    await expect(resolveRfc64CatalogAuthorizationRosterV1(
      CG,
      undefined,
      liveRoster,
    )).resolves.toEqual([LOCAL]);
    expect(liveRoster).toHaveBeenCalledOnce();

    const authorizationScope = Object.freeze({
      networkId: NETWORK,
      contextGraphId: CG,
      policyDigest: `0x${'51'.repeat(32)}` as Digest32V1,
      ownershipTransitionDigest: null,
      policyEra: '0',
      policyVersion: '0',
      administrativeDelegationDigest: null,
      rosterVersion: '7',
      memberAddresses: Object.freeze([LOCAL_OTHER]),
    }) satisfies Readonly<Rfc64CatalogLocalAuthorizationScopeV1>;
    expect(await resolveRfc64CatalogAuthorizationRosterV1(
      CG,
      authorizationScope,
      liveRoster,
    )).toEqual([LOCAL_OTHER]);
    expect(await resolveRfc64CatalogAuthorizationRosterV1(
      CG_OTHER,
      authorizationScope,
      liveRoster,
    )).toBeNull();
    expect(liveRoster).toHaveBeenCalledOnce();
  });

  it('classifies every protocol operation through one exhaustive authority table', () => {
    const cases: readonly (readonly [
      Rfc64CatalogAuthorityOperationV1,
      'serving' | 'receiving',
    ])[] = [
      ['announce-outbound', 'serving'],
      ['announce-inbound', 'receiving'],
      ['fetch-outbound', 'receiving'],
      ['fetch-inbound', 'serving'],
      ['catalog-object-fetch-outbound', 'receiving'],
      ['catalog-object-fetch-inbound', 'serving'],
      ['ka-bundle-fetch-outbound', 'receiving'],
      ['ka-bundle-fetch-inbound', 'serving'],
      ['current-head-discovery-outbound', 'receiving'],
      ['current-head-discovery-inbound', 'serving'],
    ];
    expect(cases.map(([operation]) => [
      operation,
      rfc64CatalogAuthorityDirectionV1(operation),
    ])).toEqual(cases);
  });

  it('supports an explicit open-only registry without a dummy identity authority', async () => {
    const subject = new Rfc64CatalogAccessPolicyRegistryV1();
    const openPolicy = policy(0, 1);
    const openDigest = digestFor(openPolicy);
    subject.accept({ policy: openPolicy, policyDigest: openDigest });
    await expect(subject.authorize(authInput('fetch-inbound', openDigest)))
      .resolves.toEqual({ accessPolicy: 0, policyDigest: openDigest });

    const privatePolicy = policy(1, 1);
    const privateDigest = digestFor(privatePolicy);
    expect(() => subject.accept({
      policy: privatePolicy,
      policyDigest: privateDigest,
      roster: roster(privateDigest),
    })).toThrow(/requires explicit access-policy authority/u);
  });

  it('keeps both open-sharing cells SWM-equivalent without resolving a roster identity', async () => {
    for (const publishPolicy of [0, 1] as const) {
      let resolverCalls = 0;
      const acceptedPolicy = policy(0, publishPolicy);
      const policyDigest = digestFor(acceptedPolicy);
      const subject = new Rfc64CatalogAccessPolicyRegistryV1({
        localAgentAddress: LOCAL,
        resolveRemoteAgentAddress: async () => {
          resolverCalls += 1;
          return null;
        },
      });
      subject.accept({ policy: acceptedPolicy, policyDigest });
      for (const operation of OPERATIONS) {
        await expect(subject.authorize(authInput(operation, policyDigest))).resolves.toEqual({
          accessPolicy: 0,
          policyDigest,
        });
      }
      expect(subject.isSwmAuthorAuthorized({
        networkId: NETWORK,
        contextGraphId: CG,
        policyDigest,
        authorAddress: OUTSIDER,
      })).toBe(true);
      expect(resolverCalls).toBe(0);
    }
  });

  it('keeps both invite-only cells SWM-equivalent and requires current members', async () => {
    for (const publishPolicy of [0, 1] as const) {
      const acceptedPolicy = policy(1, publishPolicy);
      const policyDigest = digestFor(acceptedPolicy);
      const subject = registry();
      subject.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });
      for (const operation of OPERATIONS) {
        await expect(subject.authorize(authInput(operation, policyDigest))).resolves.toEqual({
          accessPolicy: 1,
          policyDigest,
        });
      }
      expect(subject.isSwmAuthorAuthorized({
        networkId: NETWORK,
        contextGraphId: CG,
        policyDigest,
        authorAddress: REMOTE,
      })).toBe(true);
      expect(subject.isSwmAuthorAuthorized({
        networkId: NETWORK,
        contextGraphId: CG,
        policyDigest,
        authorAddress: OUTSIDER,
      })).toBe(false);
    }
  });

  it('passes the exact private Context Graph into peer identity resolution', async () => {
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const resolutions: Array<{ peerId: string; contextGraphId: string }> = [];
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      localAgentAddress: LOCAL,
      resolveRemoteAgentAddress: async (peerId, contextGraphId) => {
        resolutions.push({ peerId, contextGraphId });
        return REMOTE;
      },
    });
    subject.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });

    await expect(subject.authorize(authInput('fetch-outbound', policyDigest)))
      .resolves.toEqual({ accessPolicy: 1, policyDigest });
    expect(resolutions).toEqual([{ peerId: '12D3KooRemote', contextGraphId: CG }]);
  });

  it('resolves the local private principal independently for each Context Graph', async () => {
    const resolutions: string[] = [];
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      resolveLocalAgentAddress: async (contextGraphId) => {
        resolutions.push(contextGraphId);
        return contextGraphId === CG ? LOCAL : LOCAL_OTHER;
      },
      resolveRemoteAgentAddress: async () => REMOTE,
    });
    const firstPolicy = policy(1, 1);
    const firstDigest = digestFor(firstPolicy);
    subject.accept({
      policy: firstPolicy,
      policyDigest: firstDigest,
      roster: roster(firstDigest),
    });
    const secondPolicy = policy(1, 1, CG_OTHER);
    const secondDigest = digestFor(secondPolicy);
    subject.accept({
      policy: secondPolicy,
      policyDigest: secondDigest,
      roster: roster(secondDigest, {
        contextGraphId: CG_OTHER,
        localAgentAddress: LOCAL_OTHER,
      }),
    });

    for (const operation of OPERATIONS) {
      await expect(subject.authorize(authInput(operation, firstDigest)))
        .resolves.toEqual({ accessPolicy: 1, policyDigest: firstDigest });
      await expect(subject.authorize(authInput(
        operation,
        secondDigest,
        CG_OTHER,
      ))).resolves.toEqual({ accessPolicy: 1, policyDigest: secondDigest });
    }
    expect(resolutions).toEqual(OPERATIONS.flatMap(() => [CG, CG_OTHER]));
    expect(subject.isSwmAuthorAuthorized({
      networkId: NETWORK,
      contextGraphId: CG_OTHER,
      policyDigest: secondDigest,
      authorAddress: LOCAL_OTHER,
    })).toBe(true);
  });

  it('reuses one live local roster only inside the exact operation and peer scope', async () => {
    const scopes: Array<Rfc64CatalogLocalAuthorizationScopeV1 | undefined> = [];
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      resolveLocalAgentAddress: async (_contextGraphId, scope) => {
        scopes.push(scope);
        return LOCAL;
      },
      resolveRemoteAgentAddress: async () => REMOTE,
    });
    subject.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });

    await withRfc64CatalogAccessAuthorizationScopeV1(async () => {
      await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
        .resolves.toEqual({ accessPolicy: 1, policyDigest });
      await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
        .resolves.toEqual({ accessPolicy: 1, policyDigest });
      await expect(subject.authorize(authInput('fetch-outbound', policyDigest)))
        .resolves.toEqual({ accessPolicy: 1, policyDigest });
      await expect(subject.authorize({
        ...authInput('fetch-inbound', policyDigest),
        remotePeerId: '12D3KooOtherRemote',
      })).resolves.toEqual({ accessPolicy: 1, policyDigest });
    });

    expect(scopes).toHaveLength(4);
    expect(scopes[0]).toBeUndefined();
    expect(scopes[1]).toEqual({
      networkId: NETWORK,
      contextGraphId: CG,
      policyDigest,
      ownershipTransitionDigest: null,
      policyEra: '0',
      policyVersion: '0',
      administrativeDelegationDigest: null,
      rosterVersion: '0',
      memberAddresses: [LOCAL],
    });
    expect(Object.isFrozen(scopes[1])).toBe(true);
    expect(Object.isFrozen(scopes[1]!.memberAddresses)).toBe(true);
    expect(scopes[2]).toBeUndefined();
    expect(scopes[3]).toBeUndefined();

    await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
      .resolves.toEqual({ accessPolicy: 1, policyDigest });
    expect(scopes[4]).toBeUndefined();
  });

  it('binds transport pre/post-await checks to one authorization scope', async () => {
    const scopes: Array<Rfc64CatalogLocalAuthorizationScopeV1 | undefined> = [];
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      resolveLocalAgentAddress: async (_contextGraphId, scope) => {
        scopes.push(scope);
        return LOCAL;
      },
      resolveRemoteAgentAddress: async () => REMOTE,
    });
    subject.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });

    await expect(withCurrentRfc64CatalogPolicyV1(
      async () => {
        if (await subject.authorize(authInput('fetch-inbound', policyDigest)) === null) {
          throw new Error('authorization denied');
        }
      },
      async () => 'transferred',
    )).resolves.toBe('transferred');

    expect(scopes).toHaveLength(2);
    expect(scopes[0]).toBeUndefined();
    expect(scopes[1]?.memberAddresses).toEqual([LOCAL]);
  });

  it('rechecks local and remote identity bindings on a scoped post-await check', async () => {
    let localAddress: EvmAddressV1 | null = LOCAL;
    let remoteAddress: EvmAddressV1 | null = REMOTE;
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      resolveLocalAgentAddress: async () => localAddress,
      resolveRemoteAgentAddress: async () => remoteAddress,
    });
    subject.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });

    await withRfc64CatalogAccessAuthorizationScopeV1(async () => {
      await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
        .resolves.toEqual({ accessPolicy: 1, policyDigest });
      localAddress = null;
      await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
        .resolves.toBeNull();
      localAddress = LOCAL;
      remoteAddress = null;
      await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
        .resolves.toBeNull();
    });
  });

  it('expires a capability before detached async work can reuse it', async () => {
    const scopes: Array<Rfc64CatalogLocalAuthorizationScopeV1 | undefined> = [];
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      resolveLocalAgentAddress: async (_contextGraphId, scope) => {
        scopes.push(scope);
        return LOCAL;
      },
      resolveRemoteAgentAddress: async () => REMOTE,
    });
    subject.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });

    let releaseDetached!: () => void;
    let detachedAuthorization!: Promise<unknown>;
    await withRfc64CatalogAccessAuthorizationScopeV1(async () => {
      await subject.authorize(authInput('fetch-inbound', policyDigest));
      const gate = new Promise<void>((resolve) => {
        releaseDetached = resolve;
      });
      detachedAuthorization = (async () => {
        await gate;
        return subject.authorize(authInput('fetch-inbound', policyDigest));
      })();
    });
    releaseDetached();
    await expect(detachedAuthorization).resolves.toEqual({ accessPolicy: 1, policyDigest });
    expect(scopes).toHaveLength(2);
    expect(scopes[0]).toBeUndefined();
    expect(scopes[1]).toBeUndefined();
  });

  it('denies a scoped recheck when its exact held generation rotates', async () => {
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      resolveLocalAgentAddress: async () => LOCAL,
      resolveRemoteAgentAddress: async () => REMOTE,
    });
    subject.acceptCurrent({
      policy: acceptedPolicy,
      policyDigest,
      roster: roster(policyDigest),
    });

    await withRfc64CatalogAccessAuthorizationScopeV1(async () => {
      await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
        .resolves.toEqual({ accessPolicy: 1, policyDigest });
      subject.acceptAuthoritativeCurrent({
        policy: acceptedPolicy,
        policyDigest,
        roster: {
          ...roster(policyDigest),
          version: '1',
          previousRosterDigest: `0x${'61'.repeat(32)}` as Digest32V1,
        },
      });
      await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
        .resolves.toBeNull();
    });
  });

  it('fails closed when the per-CG resolver reports no unique local principal', async () => {
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      // Both no match and multiple ambiguous matches collapse to the registry's
      // sole fail-closed resolver result.
      resolveLocalAgentAddress: async () => null,
      resolveRemoteAgentAddress: async () => REMOTE,
    });
    subject.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });

    await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
      .resolves.toBeNull();
  });

  it('rejects a private authorization when policy rotates during local resolution', async () => {
    let finishLocalResolution: ((address: EvmAddressV1) => void) | undefined;
    const initialPolicy = policy(1, 1);
    const initialDigest = digestFor(initialPolicy);
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      resolveLocalAgentAddress: async () => new Promise<EvmAddressV1>((resolve) => {
        finishLocalResolution = resolve;
      }),
      resolveRemoteAgentAddress: async () => REMOTE,
    });
    subject.acceptCurrent({
      policy: initialPolicy,
      policyDigest: initialDigest,
      roster: roster(initialDigest),
    });

    const authorization = subject.authorize(authInput('fetch-inbound', initialDigest));
    await vi.waitFor(() => expect(finishLocalResolution).toBeTypeOf('function'));
    const successorPolicy = {
      ...policy(1, 1),
      version: '1',
      previousPolicyDigest: initialDigest,
    } satisfies ContextGraphPolicyV1;
    const successorDigest = digestFor(successorPolicy);
    subject.acceptCurrent({
      policy: successorPolicy,
      policyDigest: successorDigest,
      roster: roster(successorDigest),
    });
    finishLocalResolution!(LOCAL);

    await expect(authorization).resolves.toBeNull();
    expect(subject.lookup(NETWORK, CG)?.policyDigest).toBe(successorDigest);
  });

  it('requires exactly one local private-authority source', () => {
    expect(() => new Rfc64CatalogAccessPolicyRegistryV1({
      localAgentAddress: LOCAL,
      resolveLocalAgentAddress: async () => LOCAL,
      resolveRemoteAgentAddress: async () => REMOTE,
    } as never)).toThrow(/exactly one/u);
    expect(() => new Rfc64CatalogAccessPolicyRegistryV1({
      resolveRemoteAgentAddress: async () => REMOTE,
    } as never)).toThrow(/exactly one/u);
  });

  it('requires the serving side to hold the provider role', async () => {
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);

    const localNotProvider = registry();
    localNotProvider.accept({
      policy: acceptedPolicy,
      policyDigest,
      roster: roster(policyDigest, { localProvider: false }),
    });
    for (const operation of [
      'announce-outbound',
      'fetch-inbound',
      'catalog-object-fetch-inbound',
      'ka-bundle-fetch-inbound',
    ] as const) {
      await expect(localNotProvider.authorize(authInput(operation, policyDigest)))
        .resolves.toBeNull();
    }

    const remoteNotProvider = registry();
    remoteNotProvider.accept({
      policy: acceptedPolicy,
      policyDigest,
      roster: roster(policyDigest, { remoteProvider: false }),
    });
    for (const operation of [
      'announce-inbound',
      'fetch-outbound',
      'catalog-object-fetch-outbound',
      'ka-bundle-fetch-outbound',
    ] as const) {
      await expect(remoteNotProvider.authorize(authInput(operation, policyDigest)))
        .resolves.toBeNull();
    }
  });

  it('denies unknown peers, stale digests, and missing private membership', async () => {
    const acceptedPolicy = policy(1, 0);
    const policyDigest = digestFor(acceptedPolicy);
    const outsider = registry(OUTSIDER);
    outsider.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });
    await expect(outsider.authorize(authInput('fetch-inbound', policyDigest)))
      .resolves.toBeNull();
    await expect(outsider.authorize(authInput(
      'fetch-inbound',
      `0x${'ab'.repeat(32)}` as Digest32V1,
    ))).resolves.toBeNull();
    const unresolved = registry(null);
    unresolved.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });
    await expect(unresolved.authorize(authInput('fetch-inbound', policyDigest)))
      .resolves.toBeNull();
  });

  describe('within one exchange', () => {
    const NEW_MEMBER = '0x6666666666666666666666666666666666666666' as EvmAddressV1;

    /** A node of `LOCAL`; its agents, what the chain says about it, who a peer is and the clock can be changed. */
    function node() {
      const acceptedPolicy = policy(1, 1);
      const policyDigest = digestFor(acceptedPolicy);
      const state = {
        ownAgents: [LOCAL],
        chain: LOCAL as EvmAddressV1 | null,
        peers: new Map<string, EvmAddressV1>([['member', REMOTE], ['outsider', OUTSIDER], ['newcomer', NEW_MEMBER]]),
        nowMs: 1_000,
        chainAnswers: Promise.resolve(),
        peerAnswers: Promise.resolve(),
        /** Reads of the chain: questions that couldn't be answered from the accepted list. */
        reads: 0,
        lookups: [] as string[],
      };
      vi.spyOn(performance, 'now').mockImplementation(() => state.nowMs);
      const registry = new Rfc64CatalogAccessPolicyRegistryV1({
        resolveLocalAgentAddress: async (_contextGraphId, scope) => {
          if (scope !== undefined) {
            // Like the node: when more than one of its agents is on the list, none stands for it.
            const own = scope.memberAddresses.filter((member) => state.ownAgents.includes(member));
            return own.length === 1 ? own[0]! : null;
          }
          state.reads += 1;
          await state.chainAnswers;
          return state.chain !== null && state.ownAgents.includes(state.chain) ? state.chain : null;
        },
        resolveRemoteAgentAddress: async (peerId) => {
          state.lookups.push(peerId);
          await state.peerAnswers;
          return state.peers.get(peerId) ?? null;
        },
      });
      const accept = (version: string, ...members: EvmAddressV1[]) => registry.acceptAuthoritativeCurrent({
        policy: acceptedPolicy,
        policyDigest,
        roster: {
          ...roster(policyDigest),
          version,
          previousRosterDigest: version === '0' ? null : `0x${'61'.repeat(32)}` as Digest32V1,
          members: members.map((agentAddress) => ({ agentAddress, roles: ['holder', 'provider'] })),
        },
      });
      accept('0', LOCAL, REMOTE);
      const allowed = async (operation: Rfc64CatalogAccessOperationV1, remotePeerId = 'member') =>
        await registry.authorize({ ...authInput(operation, policyDigest), remotePeerId }) !== null;
      return { state, accept, allowed };
    }

    afterEach(() => { vi.restoreAllMocks(); });

    it('reads the chain once for all its transfers and looks up the peer for each', async () => {
      const { state, allowed } = node();
      state.peers.set('second-member', REMOTE);
      const operations = ['fetch-outbound', 'catalog-object-fetch-outbound', 'ka-bundle-fetch-outbound', 'ka-bundle-fetch-outbound'] as const;

      for (const operation of operations) expect(await allowed(operation)).toBe(true);
      expect(state.reads).toBe(operations.length); // On its own every transfer reads.

      state.reads = 0;
      state.lookups.length = 0;
      await withCatalogExchange(async () => {
        for (const operation of operations) expect(await allowed(operation)).toBe(true);
        expect(await allowed('announce-outbound', 'outsider')).toBe(false);
        // An exchange inside of it is part of it.
        expect(await withCatalogExchange(() => allowed('announce-outbound', 'second-member'))).toBe(true);
        expect(await allowed('head-replay-outbound')).toBe(true);
      });
      expect(state.reads).toBe(1);
      expect(state.lookups).toEqual([...operations.map(() => 'member'), 'outsider', 'second-member', 'member']);
    });

    it('goes by who the peer is at each transfer', async () => {
      const { state, allowed } = node();
      await withCatalogExchange(async () => {
        expect(await allowed('fetch-outbound')).toBe(true);
        state.peers.set('member', OUTSIDER); // The peer now acts for somebody who isn't in the graph.
        expect(await allowed('fetch-outbound')).toBe(false);
        state.peers.set('member', REMOTE);
        expect(await allowed('fetch-outbound')).toBe(true);
      });
      expect(state.reads).toBe(1);
    });

    it('goes by the agent that the chain named, also when another one of this node is on the accepted list', async () => {
      const { state, accept, allowed } = node();
      state.ownAgents = [LOCAL, NEW_MEMBER];
      accept('1', LOCAL, REMOTE, NEW_MEMBER);
      await withCatalogExchange(async () => {
        for (let transfer = 0; transfer < 3; transfer += 1) expect(await allowed('fetch-outbound')).toBe(true);
        expect(state.reads).toBe(1);

        state.ownAgents = [NEW_MEMBER]; // The node doesn't have the named agent any more.
        expect(await allowed('fetch-outbound')).toBe(false);
        expect(state.reads).toBe(2);

        state.chain = NEW_MEMBER;
        for (let transfer = 0; transfer < 3; transfer += 1) expect(await allowed('fetch-outbound')).toBe(true);
        expect(state.reads).toBe(3);
      });
    });

    it.each([['within an exchange', true], ['on its own', false]])(
      'goes by the named agent also when a transfer %s is checked after its work', async (_when, inExchange) => {
        const { state, accept, allowed } = node();
        state.ownAgents = [LOCAL, NEW_MEMBER];
        accept('1', LOCAL, REMOTE, NEW_MEMBER);
        const transfer = async (operation: Rfc64CatalogAccessOperationV1) => withCurrentRfc64CatalogPolicyV1(
          async () => { if (!await allowed(operation)) throw new Error('refused'); },
          async () => 'transferred',
        ).catch((error: Error) => error.message);
        const all = async () => [await transfer('fetch-outbound'), await transfer('ka-bundle-fetch-outbound'), await transfer('fetch-inbound')];
        expect(await (inExchange ? withCatalogExchange(all) : all())).toEqual(['transferred', 'transferred', 'transferred']);
        expect(state.reads).toBe(inExchange ? 2 : 3);
      },
    );

    it('asks the chain afresh for everything that a peer wants', async () => {
      const { state, allowed } = node();
      // Asking for the current catalog reaches this as a fetch.
      const requests = ['announce-inbound', 'head-replay-inbound', 'fetch-inbound', 'catalog-object-fetch-inbound', 'ka-bundle-fetch-inbound'] as const;
      // A request can come in over a connection that was made within an exchange.
      await withCatalogExchange(async () => {
        expect(await allowed('fetch-outbound')).toBe(true);
        for (const operation of requests) expect(await allowed(operation)).toBe(true);
        expect(state.reads).toBe(1 + requests.length);
        state.chain = null;
        for (const operation of requests) expect(await allowed(operation)).toBe(false);
      });
    });

    it('goes by another member list as soon as it is accepted', async () => {
      const { state, accept, allowed } = node();
      await withCatalogExchange(async () => {
        expect(await allowed('announce-outbound')).toBe(true);
        expect(await allowed('announce-outbound', 'newcomer')).toBe(false);

        accept('1', LOCAL, NEW_MEMBER); // One member is removed, another one is added.
        expect(await allowed('announce-outbound')).toBe(false);
        expect(await allowed('announce-outbound', 'newcomer')).toBe(true);
        expect(state.reads).toBe(2);

        accept('2', REMOTE, NEW_MEMBER); // This node's own agent is removed.
        state.chain = null;
        expect(await allowed('announce-outbound', 'newcomer')).toBe(false);
        expect(state.reads).toBe(3);
      });
    });

    it('lets a new member in as soon as the chain names it', async () => {
      const { state, allowed } = node();
      state.chain = null; // The own agent is on the accepted list, the chain's answer is older.
      await withCatalogExchange(async () => {
        expect(await allowed('fetch-outbound')).toBe(false);
        state.chain = LOCAL;
        expect(await allowed('fetch-outbound')).toBe(true);
        expect(state.reads).toBe(2);
      });
    });

    it('reads the chain again after five seconds', async () => {
      const { state, allowed } = node();
      await withCatalogExchange(async () => {
        expect(await allowed('ka-bundle-fetch-outbound')).toBe(true);
        state.nowMs += 4_999;
        expect(await allowed('ka-bundle-fetch-outbound')).toBe(true);
        expect(state.reads).toBe(1);
        state.nowMs += 1;
        state.chain = null;
        expect(await allowed('ka-bundle-fetch-outbound')).toBe(false);
        expect(state.reads).toBe(2);
        expect(await allowed('ka-bundle-fetch-outbound')).toBe(false);
        expect(state.reads).toBe(3); // A refusal isn't kept.
      });
    });

    it('counts the time that it takes to look up the peer', async () => {
      const { state, allowed } = node();
      await withCatalogExchange(async () => {
        expect(await allowed('fetch-outbound')).toBe(true);
        state.nowMs += 4_000;
        let answer!: () => void;
        state.peerAnswers = new Promise<void>((resolve) => { answer = resolve; });
        const next = allowed('fetch-outbound');
        state.nowMs += 1_000;
        answer();
        expect(await next).toBe(true);
        expect(state.reads).toBe(2);
      });
    });

    it('counts the five seconds from the question, not from the answer', async () => {
      const { state, allowed } = node();
      let answer!: () => void;
      state.chainAnswers = new Promise<void>((resolve) => { answer = resolve; });
      await withCatalogExchange(async () => {
        const first = allowed('fetch-outbound');
        await vi.waitFor(() => expect(state.reads).toBe(1));
        state.nowMs += 2_000;
        answer();
        expect(await first).toBe(true);
        state.nowMs += 3_000;
        expect(await allowed('fetch-outbound')).toBe(true);
        expect(state.reads).toBe(2);
      });
    });

    it.each([
      ['no agent of the node', null],
      ['one that is not on the accepted list', OUTSIDER],
    ])('asks again once a later answer has named %s', async (_name, named) => {
      const { state, allowed } = node();
      state.ownAgents = [LOCAL, OUTSIDER];
      await withCatalogExchange(async () => {
        expect(await allowed('fetch-outbound')).toBe(true);
        state.chain = named;
        expect(await allowed('announce-inbound')).toBe(false);
        expect(await allowed('fetch-outbound')).toBe(false);
        expect(state.reads).toBe(3);
        state.chain = LOCAL;
        for (let transfer = 0; transfer < 3; transfer += 1) expect(await allowed('fetch-outbound')).toBe(true);
        expect(state.reads).toBe(4);
      });
    });

    it.each([
      ['a yes', LOCAL, null],
      ['a no', null, LOCAL],
    ])('goes by the later one of two questions when %s to the earlier one comes in last', async (_name, earlier, later) => {
      const { state, allowed } = node();
      await withCatalogExchange(async () => {
        let answer!: () => void;
        state.chainAnswers = new Promise<void>((resolve) => { answer = resolve; });
        const first = allowed('fetch-outbound');
        await vi.waitFor(() => expect(state.reads).toBe(1));
        state.nowMs += 1;
        state.chainAnswers = Promise.resolve();
        state.chain = later;
        expect(await allowed('fetch-inbound')).toBe(later !== null);
        state.chain = earlier;
        answer();
        expect(await first).toBe(earlier !== null);
        state.chain = LOCAL;
        expect(await allowed('fetch-outbound')).toBe(true);
        expect(state.reads).toBe(later === null ? 3 : 2);
      });
    });

    it('keeps no answer for what goes on after its end, nor for another exchange', async () => {
      const { state, allowed } = node();
      const twoTransfers = async () => {
        expect(await allowed('fetch-outbound')).toBe(true);
        expect(await allowed('fetch-outbound')).toBe(true);
      };
      let goOn!: () => void;
      const ended = new Promise<void>((resolve) => { goOn = resolve; });
      let afterwards!: Promise<void>;
      await withCatalogExchange(async () => {
        await twoTransfers();
        afterwards = ended.then(async () => {
          await twoTransfers();
          await withCatalogExchange(twoTransfers); // From there a new one can begin.
        });
      });
      expect(state.reads).toBe(1);
      goOn();
      await afterwards;
      expect(state.reads).toBe(1 + 2 + 1);

      state.reads = 0;
      await Promise.all([1, 2].map(() => withCatalogExchange(twoTransfers)));
      expect(state.reads).toBe(2);
    });

    it('is still one for what was begun inside of another that ends first', async () => {
      const { state, allowed } = node();
      let goOn!: () => void;
      const ended = new Promise<void>((resolve) => { goOn = resolve; });
      let inner!: Promise<void>;
      await withCatalogExchange(async () => {
        inner = withCatalogExchange(async () => {
          await ended;
          for (let transfer = 0; transfer < 3; transfer += 1) expect(await allowed('fetch-outbound')).toBe(true);
        });
      });
      goOn();
      await inner;
      expect(state.reads).toBe(1);
    });
  });

  it.each([['fetch-inbound', 'rosterServe'], ['fetch-outbound', 'rosterAsk']] as const)(
    'attributes the membership RPC for %s across the asynchronous resolver', async (operation, site) => {
      const { RpcUsageTracker, withRpcUsageSite, withRpcUsageConsumer } = await import('@origintrail-official/dkg-chain');
      const usage = new RpcUsageTracker(() => 'evm:31337');
      const acceptedPolicy = policy(1, 1);
      const policyDigest = digestFor(acceptedPolicy);
      const subject = new Rfc64CatalogAccessPolicyRegistryV1({
        resolveRemoteAgentAddress: async () => REMOTE,
        resolveLocalAgentAddress: async () => {
          await Promise.resolve();
          withRpcUsageSite('cgAuth.rfc64Roster', () =>
            withRpcUsageConsumer('cgStorage.getContextGraph', () => usage.record('eth_call')));
          return LOCAL;
        },
      });
      subject.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });
      expect(await subject.authorize(authInput(operation, policyDigest))).not.toBeNull();
      expect(usage.drainWindow().ethCallByConsumer).toEqual({ [`cgStorage.getContextGraph:cgAuth.${site}`]: 1 });
    },
  );

  it('asks which of its own agents is a member only for a peer that is one', async () => {
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const resolveLocalAgentAddress = vi.fn(async () => LOCAL);
    let peer: EvmAddressV1 | null = null;
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      resolveLocalAgentAddress,
      resolveRemoteAgentAddress: async () => peer,
    });
    subject.accept({ policy: acceptedPolicy, policyDigest, roster: roster(policyDigest) });

    for (const noMember of [null, OUTSIDER]) {
      peer = noMember;
      for (const operation of ['announce-outbound', 'announce-inbound', 'head-replay-outbound', 'fetch-inbound'] as const) {
        await expect(subject.authorize(authInput(operation, policyDigest))).resolves.toBeNull();
      }
    }
    expect(resolveLocalAgentAddress).not.toHaveBeenCalled();

    peer = REMOTE;
    await expect(subject.authorize(authInput('fetch-inbound', policyDigest)))
      .resolves.toEqual({ accessPolicy: 1, policyDigest });
    expect(resolveLocalAgentAddress).toHaveBeenCalledTimes(1);
  });

  it('fails closed for malformed runtime operations and peer identifiers', async () => {
    for (const accessPolicy of [0, 1] as const) {
      const acceptedPolicy = policy(accessPolicy, 1);
      const policyDigest = digestFor(acceptedPolicy);
      const subject = registry();
      subject.accept({
        policy: acceptedPolicy,
        policyDigest,
        roster: accessPolicy === 1 ? roster(policyDigest) : null,
      });

      await expect(subject.authorize({
        ...authInput('fetch-inbound', policyDigest),
        operation: 'not-a-catalog-operation',
      } as never)).resolves.toBeNull();
      await expect(subject.authorize({
        ...authInput('fetch-inbound', policyDigest),
        remotePeerId: '',
      })).resolves.toBeNull();
      await expect(subject.authorize(null as never)).resolves.toBeNull();
      expect(subject.isSwmAuthorAuthorized(null as never)).toBe(false);
    }
  });

  it('snapshots the operation before awaiting peer-to-agent resolution', async () => {
    let finishResolution: ((address: EvmAddressV1) => void) | undefined;
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const subject = new Rfc64CatalogAccessPolicyRegistryV1({
      localAgentAddress: LOCAL,
      resolveRemoteAgentAddress: async () => new Promise<EvmAddressV1>((resolve) => {
        finishResolution = resolve;
      }),
    });
    subject.accept({
      policy: acceptedPolicy,
      policyDigest,
      roster: roster(policyDigest, { remoteProvider: false }),
    });

    const input = { ...authInput('fetch-outbound', policyDigest) };
    const authorization = subject.authorize(input);
    input.operation = 'fetch-inbound';
    expect(finishResolution).toBeTypeOf('function');
    finishResolution!(REMOTE);
    await expect(authorization).resolves.toBeNull();
  });

  it('binds the conditional roster exactly and snapshots mutable caller input', async () => {
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const acceptedRoster = roster(policyDigest);
    const subject = registry();
    const accepted = subject.accept({
      policy: acceptedPolicy,
      policyDigest,
      roster: acceptedRoster,
    });
    acceptedPolicy.accessPolicy = 0;
    acceptedRoster.members.splice(0, acceptedRoster.members.length);
    expect(accepted.policy.accessPolicy).toBe(1);
    expect(accepted.roster?.members).toHaveLength(2);
    await expect(subject.authorize(authInput('fetch-outbound', policyDigest)))
      .resolves.toEqual({ accessPolicy: 1, policyDigest });

    expect(() => registry().accept({
      policy: policy(1, 1),
      policyDigest,
    })).toThrow(/requires a current member roster/u);
    expect(() => registry().accept({
      policy: policy(0, 1),
      policyDigest: digestFor(policy(0, 1)),
      roster: roster(policyDigest),
    })).toThrow(/forbids an exhaustive member roster/u);
    expect(() => registry().accept({
      policy: policy(1, 1),
      policyDigest,
      roster: { ...roster(policyDigest), policyDigest: `0x${'cd'.repeat(32)}` as Digest32V1 },
    })).toThrow(/not bound to the exact accepted policy/u);
  });

  it('keeps snapshot validity separate from author membership', () => {
    const acceptedPolicy = policy(1, 1);
    const policyDigest = digestFor(acceptedPolicy);
    const acceptedRoster = roster(policyDigest);

    expect(() => assertAcceptedRfc64CatalogPolicyRosterV1(
      acceptedPolicy,
      policyDigest,
      acceptedRoster,
    )).not.toThrow();
    expect(() => assertAcceptedRfc64CatalogAuthorMembershipV1(
      acceptedPolicy,
      acceptedRoster,
      LOCAL,
    )).not.toThrow();
    expect(() => assertAcceptedRfc64CatalogAuthorMembershipV1(
      acceptedPolicy,
      acceptedRoster,
      OUTSIDER,
    )).toThrow(/author membership/u);

    const openPolicy = policy(0, 1);
    expect(() => assertAcceptedRfc64CatalogPolicyRosterV1(
      openPolicy,
      digestFor(openPolicy),
      null,
    )).not.toThrow();
    expect(() => assertAcceptedRfc64CatalogAuthorMembershipV1(
      openPolicy,
      null,
      OUTSIDER,
    )).not.toThrow();
  });

  it('allows exact replay but refuses unverified current-policy replacement', () => {
    const initial = policy(0, 1);
    const initialDigest = digestFor(initial);
    const subject = registry();
    subject.accept({ policy: initial, policyDigest: initialDigest });
    expect(subject.accept({ policy: initial, policyDigest: initialDigest }).policyDigest)
      .toBe(initialDigest);
    const replacement = { ...policy(0, 0), version: '1', previousPolicyDigest: initialDigest };
    expect(() => subject.accept({
      policy: replacement,
      policyDigest: digestFor(replacement),
    })).toThrow(/verified transition\/high-water path/u);
  });

  it('advances only across a linked monotonic accepted-current policy transition', async () => {
    const initial = policy(0, 1);
    const initialDigest = digestFor(initial);
    const subject = registry();
    subject.acceptCurrent({ policy: initial, policyDigest: initialDigest });
    const successor = {
      ...policy(0, 0),
      version: '1',
      previousPolicyDigest: initialDigest,
    } satisfies ContextGraphPolicyV1;
    const successorDigest = digestFor(successor);
    subject.acceptCurrent({ policy: successor, policyDigest: successorDigest });

    expect(subject.lookup(NETWORK, CG)?.policyDigest).toBe(successorDigest);
    await expect(subject.authorize(authInput('fetch-inbound', initialDigest)))
      .resolves.toBeNull();
    await expect(subject.authorize(authInput('fetch-inbound', successorDigest)))
      .resolves.toEqual({ accessPolicy: 0, policyDigest: successorDigest });

    const unlinked = {
      ...policy(0, 1),
      version: '2',
      previousPolicyDigest: initialDigest,
    } satisfies ContextGraphPolicyV1;
    expect(() => subject.acceptCurrent({
      policy: unlinked,
      policyDigest: digestFor(unlinked),
    })).toThrow(/exact predecessor digest/u);
    expect(subject.lookup(NETWORK, CG)?.policyDigest).toBe(successorDigest);
  });

  it('promotes an unregistered authority to finalized chain state exactly one way', () => {
    const initial = policy(0, 0);
    const initialDigest = digestFor(initial);
    const finalized = {
      ...policy(0, 0),
      governanceChainId: '31337',
      governanceContractAddress: '0x6666666666666666666666666666666666666666',
      ownershipTransitionDigest: `0x${'77'.repeat(32)}` as Digest32V1,
      source: {
        kind: 'finalized-chain' as const,
        chainId: '31337',
        contractAddress: '0x6666666666666666666666666666666666666666',
        blockNumber: '42',
        blockHash: `0x${'88'.repeat(32)}` as Digest32V1,
      },
    } satisfies ContextGraphPolicyV1;
    const finalizedDigest = digestFor(finalized);
    const subject = registry();

    subject.acceptAuthoritativeCurrent({ policy: initial, policyDigest: initialDigest });
    expect(subject.acceptAuthoritativeCurrent({
      policy: finalized,
      policyDigest: finalizedDigest,
    }).policyDigest).toBe(finalizedDigest);
    expect(subject.acceptAuthoritativeCurrent({
      policy: finalized,
      policyDigest: finalizedDigest,
    }).policyDigest).toBe(finalizedDigest);

    expect(() => subject.acceptAuthoritativeCurrent({
      policy: initial,
      policyDigest: initialDigest,
    })).toThrow(/does not advance its high-water/u);
    expect(subject.lookup(NETWORK, CG)?.policyDigest).toBe(finalizedDigest);
  });

  it('replaces orphaned finalized-chain provenance only for the same logical generation', async () => {
    const finalized = {
      ...policy(1, 1),
      governanceChainId: '31337',
      governanceContractAddress: '0x6666666666666666666666666666666666666666',
      ownershipTransitionDigest: `0x${'77'.repeat(32)}` as Digest32V1,
      source: {
        kind: 'finalized-chain' as const,
        chainId: '31337',
        contractAddress: '0x6666666666666666666666666666666666666666',
        blockNumber: '42',
        blockHash: `0x${'88'.repeat(32)}` as Digest32V1,
      },
    } satisfies ContextGraphPolicyV1;
    const finalizedDigest = digestFor(finalized);
    const finalizedRoster = {
      ...roster(finalizedDigest),
      ownershipTransitionDigest: finalized.ownershipTransitionDigest,
    };
    const rederived = {
      ...finalized,
      source: {
        ...finalized.source,
        blockNumber: '43',
        blockHash: `0x${'99'.repeat(32)}` as Digest32V1,
      },
    } satisfies ContextGraphPolicyV1;
    const rederivedDigest = digestFor(rederived);
    const rederivedRoster = { ...finalizedRoster, policyDigest: rederivedDigest };
    const subject = registry();

    subject.acceptAuthoritativeCurrent({
      policy: finalized,
      policyDigest: finalizedDigest,
      roster: finalizedRoster,
    });
    const mismatchedDigest = `0x${'bb'.repeat(32)}` as Digest32V1;
    expect(() => subject.acceptAuthoritativeCurrent({
      policy: finalized,
      policyDigest: mismatchedDigest,
      roster: { ...finalizedRoster, policyDigest: mismatchedDigest },
    })).toThrow(/does not advance its high-water/u);
    expect(rederivedDigest).not.toBe(finalizedDigest);
    expect(subject.acceptAuthoritativeCurrent({
      policy: rederived,
      policyDigest: rederivedDigest,
      roster: rederivedRoster,
    }).policyDigest).toBe(rederivedDigest);
    await expect(subject.authorize(authInput('fetch-inbound', finalizedDigest)))
      .resolves.toBeNull();
    await expect(subject.authorize(authInput('fetch-inbound', rederivedDigest)))
      .resolves.toEqual({ accessPolicy: 1, policyDigest: rederivedDigest });

    const changedPolicy = {
      ...rederived,
      publishPolicy: 0 as const,
      publishAuthority: CURATOR,
    } satisfies ContextGraphPolicyV1;
    const changedPolicyDigest = digestFor(changedPolicy);
    expect(() => subject.acceptAuthoritativeCurrent({
      policy: changedPolicy,
      policyDigest: changedPolicyDigest,
      roster: { ...rederivedRoster, policyDigest: changedPolicyDigest },
    })).toThrow(/does not advance its high-water/u);
    expect(subject.lookup(NETWORK, CG)?.policyDigest).toBe(rederivedDigest);
  });

  it('replaces orphaned provenance for a public catalog that carries no roster', async () => {
    // The null-roster branch: a public catalog has no member roster at all, so
    // the re-mine must be admitted on policy provenance alone.
    const finalized = {
      ...policy(0, 1),
      // A finalized-chain policy must carry the matching governance tuple.
      governanceChainId: '31337',
      governanceContractAddress: '0x6666666666666666666666666666666666666666',
      source: {
        kind: 'finalized-chain' as const,
        chainId: '31337',
        contractAddress: '0x6666666666666666666666666666666666666666',
        blockNumber: '42',
        blockHash: `0x${'88'.repeat(32)}` as Digest32V1,
      },
    } satisfies ContextGraphPolicyV1;
    const finalizedDigest = digestFor(finalized);
    const rederived = {
      ...finalized,
      source: { ...finalized.source, blockNumber: '43', blockHash: `0x${'99'.repeat(32)}` as Digest32V1 },
    } satisfies ContextGraphPolicyV1;
    const rederivedDigest = digestFor(rederived);
    const subject = registry();

    subject.acceptAuthoritativeCurrent({
      policy: finalized, policyDigest: finalizedDigest, roster: null,
    });
    expect(subject.acceptAuthoritativeCurrent({
      policy: rederived, policyDigest: rederivedDigest, roster: null,
    }).policyDigest).toBe(rederivedDigest);
    await expect(subject.authorize(authInput('fetch-inbound', rederivedDigest)))
      .resolves.toEqual({ accessPolicy: 0, policyDigest: rederivedDigest });
  });

  it('refuses a re-mine that grows a roster onto a previously public catalog', () => {
    // A roster appearing is a generation change, not provenance recovery.
    const finalized = {
      ...policy(0, 1),
      // A finalized-chain policy must carry the matching governance tuple.
      governanceChainId: '31337',
      governanceContractAddress: '0x6666666666666666666666666666666666666666',
      source: {
        kind: 'finalized-chain' as const,
        chainId: '31337',
        contractAddress: '0x6666666666666666666666666666666666666666',
        blockNumber: '42',
        blockHash: `0x${'88'.repeat(32)}` as Digest32V1,
      },
    } satisfies ContextGraphPolicyV1;
    const finalizedDigest = digestFor(finalized);
    const rederived = {
      ...finalized,
      source: { ...finalized.source, blockNumber: '43', blockHash: `0x${'99'.repeat(32)}` as Digest32V1 },
    } satisfies ContextGraphPolicyV1;
    const rederivedDigest = digestFor(rederived);
    const subject = registry();

    subject.acceptAuthoritativeCurrent({
      policy: finalized, policyDigest: finalizedDigest, roster: null,
    });
    expect(() => subject.acceptAuthoritativeCurrent({
      policy: rederived,
      policyDigest: rederivedDigest,
      roster: { ...roster(rederivedDigest), version: '1' },
    })).toThrow(/forbids an exhaustive member roster/u);
    expect(subject.lookup(NETWORK, CG)?.policyDigest).toBe(finalizedDigest);
  });

  it.each([
    ['advances', '1'],
    ['changes at the version it holds', '0'],
  ])('recovers when the event block is re-mined while the roster %s', async (_case, version) => {
    // Without this path the node wedges: `policyAdvanced` sees no era/version
    // bump, and `rosterCurrent` requires the unchanged digest the new block
    // already invalidated.
    const finalized = {
      ...policy(1, 1),
      // A finalized-chain policy must carry the matching governance tuple.
      governanceChainId: '31337',
      governanceContractAddress: '0x6666666666666666666666666666666666666666',
      source: {
        kind: 'finalized-chain' as const,
        chainId: '31337',
        contractAddress: '0x6666666666666666666666666666666666666666',
        blockNumber: '42',
        blockHash: `0x${'88'.repeat(32)}` as Digest32V1,
      },
    } satisfies ContextGraphPolicyV1;
    const finalizedDigest = digestFor(finalized);
    const rederived = {
      ...finalized,
      source: { ...finalized.source, blockNumber: '43', blockHash: `0x${'99'.repeat(32)}` as Digest32V1 },
    } satisfies ContextGraphPolicyV1;
    const rederivedDigest = digestFor(rederived);
    const subject = registry();

    subject.acceptAuthoritativeCurrent({
      policy: finalized, policyDigest: finalizedDigest,
      roster: { ...roster(finalizedDigest), members: roster(finalizedDigest).members.filter(({ agentAddress }) => agentAddress !== REMOTE) },
    });
    await expect(subject.authorize(authInput('fetch-inbound', finalizedDigest))).resolves.toBeNull();
    expect(subject.acceptAuthoritativeCurrent({
      policy: rederived,
      policyDigest: rederivedDigest,
      roster: { ...roster(rederivedDigest), version },
    }).policyDigest).toBe(rederivedDigest);
    await expect(subject.authorize(authInput('fetch-inbound', rederivedDigest)))
      .resolves.toEqual({ accessPolicy: 1, policyDigest: rederivedDigest });
  });

  it('still refuses a roster rollback carried on a re-mined event block', () => {
    // The widened path never goes back: a lower roster version under new
    // provenance must keep failing closed.
    const finalized = {
      ...policy(1, 1),
      // A finalized-chain policy must carry the matching governance tuple.
      governanceChainId: '31337',
      governanceContractAddress: '0x6666666666666666666666666666666666666666',
      source: {
        kind: 'finalized-chain' as const,
        chainId: '31337',
        contractAddress: '0x6666666666666666666666666666666666666666',
        blockNumber: '42',
        blockHash: `0x${'88'.repeat(32)}` as Digest32V1,
      },
    } satisfies ContextGraphPolicyV1;
    const finalizedDigest = digestFor(finalized);
    const subject = registry();
    subject.acceptAuthoritativeCurrent({
      policy: finalized,
      policyDigest: finalizedDigest,
      roster: { ...roster(finalizedDigest), version: '5' },
    });

    const rederived = {
      ...finalized,
      source: { ...finalized.source, blockNumber: '43', blockHash: `0x${'99'.repeat(32)}` as Digest32V1 },
    } satisfies ContextGraphPolicyV1;
    const rederivedDigest = digestFor(rederived);
    expect(() => subject.acceptAuthoritativeCurrent({
      policy: rederived,
      policyDigest: rederivedDigest,
      roster: { ...roster(rederivedDigest), version: '4' },
    })).toThrow(/does not advance its high-water/u);
    expect(subject.lookup(NETWORK, CG)?.policyDigest).toBe(finalizedDigest);
  });

  it('takes a roster that changes at the version it holds', async () => {
    const privatePolicy = policy(1, 0);
    const policyDigest = digestFor(privatePolicy);
    const held: MemberRosterV1 = { ...roster(policyDigest), version: '2' };
    const withoutRemote = held.members.filter(({ agentAddress }) => agentAddress !== REMOTE);
    const subject = registry();
    const accept = (next: MemberRosterV1) => subject.acceptAuthoritativeCurrent({ policy: privatePolicy, policyDigest, roster: next });

    accept(held);
    await expect(subject.authorize(authInput('fetch-inbound', policyDigest))).resolves.not.toBeNull();
    expect(accept({ ...held, members: withoutRemote }).roster?.members).toEqual(withoutRemote);
    await expect(subject.authorize(authInput('fetch-inbound', policyDigest))).resolves.toBeNull();
    expect(accept(held).roster).toEqual(held);
    expect(() => accept({ ...held, version: '1', members: withoutRemote })).toThrow(/does not advance its high-water/u);
    expect(subject.lookup(NETWORK, CG)?.roster).toEqual(held);
  });

  it('rejects a stale unregistered roster after a newer curator generation', () => {
    const privatePolicy = policy(1, 0);
    const policyDigest = digestFor(privatePolicy);
    const initialRoster = roster(policyDigest);
    const newerRoster: MemberRosterV1 = {
      ...initialRoster,
      version: '2',
      members: initialRoster.members.filter(({ agentAddress }) => agentAddress !== REMOTE),
    };
    const staleRoster: MemberRosterV1 = {
      ...initialRoster,
      version: '1',
    };
    const subject = registry();

    subject.acceptAuthoritativeCurrent({
      policy: privatePolicy,
      policyDigest,
      roster: initialRoster,
    });
    expect(subject.acceptAuthoritativeCurrent({
      policy: privatePolicy,
      policyDigest,
      roster: newerRoster,
    }).roster?.version).toBe('2');
    expect(() => subject.acceptAuthoritativeCurrent({
      policy: privatePolicy,
      policyDigest,
      roster: staleRoster,
    })).toThrow(/does not advance its high-water/u);
    expect(subject.lookup(NETWORK, CG)?.roster).toEqual(newerRoster);
  });
});
