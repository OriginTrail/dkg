// SPDX-License-Identifier: Apache-2.0

import { assertNetworkIdV1, assertContextGraphIdV1, type NetworkIdV1, type ContextGraphIdV1, type ContextGraphPolicyV1 } from '@origintrail-official/dkg-core';
import type { Rfc64PublicCatalogServiceV1 } from './public-catalog-service-v1.js';

type Accepted = NonNullable<ReturnType<Rfc64PublicCatalogServiceV1['acceptedPolicySnapshot']>>;
const generations = new WeakMap<readonly string[], Accepted>();

function memberAddresses(accepted: Accepted) {
  if (accepted.roster === null) return null;
  const members = Object.freeze(accepted.roster.members.map(({ agentAddress }) => agentAddress));
  generations.set(members, accepted);
  return members;
}

/** The service wraps snapshots afresh. The immutable policy and roster
 * references identify the accepted generation across that wrapper. */
export function privateRosterGuard(members: readonly string[], read: () => readonly string[] | null | undefined) {
  const accepted = generations.get(members);
  const prior = [...members];
  return () => {
    const live = read();
    if (!live) return false;
    const current = generations.get(live);
    if (accepted || current) return !!accepted && !!current && current.policy === accepted.policy
      && current.roster === accepted.roster && current.policyDigest === accepted.policyDigest;
    return live.length === prior.length && live.every((address, index) => address === prior[index]);
  };
}

/** Accepted private roster resolution preserves fail-closed configured selections and live join proof. */
export function resolveRfc64PrivateReadRoster(input: {
  readonly activeNetworkId: string | undefined;
  readonly acceptedPolicies: readonly {
    readonly policyEnvelope: {
      readonly payload: Pick<ContextGraphPolicyV1, 'networkId' | 'contextGraphId' | 'accessPolicy'>;
    };
  }[] | undefined;
  readonly service: Pick<Rfc64PublicCatalogServiceV1, 'acceptedPolicySnapshot'> | undefined;
  readonly isJoinDerived: (contextGraphId: string) => boolean;
}, contextGraphId: string): readonly string[] | null | undefined {
    const service = input.service;
    // RFC-64 policies are keyed by the effective namespaced chain network
    // (for example `otp:20430`). `networkIdentity.networkId` is the DKG
    // genesis hash and must never be used as catalog-policy authority.
    const activeNetworkId = input.activeNetworkId;
    if (service !== undefined && activeNetworkId !== undefined) {
      let canonicalNetworkId: NetworkIdV1 | null = null;
      let canonicalContextGraphId: ContextGraphIdV1 | null = null;
      try {
        assertNetworkIdV1(activeNetworkId);
        assertContextGraphIdV1(contextGraphId);
        canonicalNetworkId = activeNetworkId;
        canonicalContextGraphId = contextGraphId;
      } catch {
        // Non-RFC-64 identifiers continue through the legacy authorization path.
      }
      if (canonicalNetworkId !== null && canonicalContextGraphId !== null) {
        const current = service.acceptedPolicySnapshot(
          canonicalNetworkId,
          canonicalContextGraphId,
        );
        if (current !== null) {
          if (current.policy.accessPolicy !== 1) return undefined;
          // A join-derived roster never authorizes a read on its own.
          if (input.isJoinDerived(contextGraphId) === true) {
            return undefined;
          }
          return memberAddresses(current);
        }
      }
    }

    // A configured private selection remains fail-closed until its authority
    // is accepted into the live registry. Bootstrap is a liveness/source hint,
    // not the ownership boundary for query authorization.
    const configured = input.acceptedPolicies?.filter(
      ({ policyEnvelope }) => (
        policyEnvelope.payload.contextGraphId === contextGraphId
        && policyEnvelope.payload.accessPolicy === 1
      ),
    ) ?? [];
    if (configured.length === 0) return undefined;
    if (service === undefined) return null;

    for (const { policyEnvelope } of configured) {
      const policy = policyEnvelope.payload;
      const current = service.acceptedPolicySnapshot(
        policy.networkId,
        policy.contextGraphId,
      );
      if (
        current !== null
        && current.policy.accessPolicy === 1
        && current.roster !== null
      ) {
        return memberAddresses(current);
      }
    }
    return null;
  }
