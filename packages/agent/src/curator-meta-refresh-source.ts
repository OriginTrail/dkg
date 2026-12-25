import type { CuratorMetaRefreshOptions } from './curator-meta-refresh.js';

export interface CuratorMetaRefreshSource {
  readonly scalarKey: string;
  readonly proof: CuratorMetaRefreshOptions['approvedMember'] | CuratorMetaRefreshOptions['memberProof'];
}

/** Live authority callbacks make reference identity part of the result-sharing contract. */
export function sameCuratorMetaRefreshSource(left: CuratorMetaRefreshSource | undefined, right: CuratorMetaRefreshSource): boolean {
  return left?.scalarKey === right.scalarKey && left.proof === right.proof;
}

/** Retained only by the in-flight scheduler state; no process-wide proof registry is needed. */
export function curatorMetaRefreshSourceKey(peerId: string, options: CuratorMetaRefreshOptions): CuratorMetaRefreshSource {
  return {
    scalarKey: JSON.stringify([
      peerId,
      options.ignoreRegistrationBinding === true,
      options.acceptMemberList === true,
      options.expectedCuratorAddress?.toLowerCase() ?? null,
      options.requirePublicDefinition === true,
      options.trustedCuratorPeerId === peerId,
      options.beforeShare !== undefined,
    ]),
    proof: options.approvedMember ?? options.memberProof,
  };
}
