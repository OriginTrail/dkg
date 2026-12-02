import type { CuratorMetaRefreshOptions } from './curator-meta-refresh.js';

// Authority acceptances carry a live revalidation callback. Equal proof fields alone do not
// establish the same contract; retain object identity without keeping expired proofs alive.
const proofIdentities = new WeakMap<object, number>();
let nextProofIdentity = 0;

function proofIdentity(proof: object | undefined): number | null {
  if (proof === undefined) return null;
  let identity = proofIdentities.get(proof);
  if (identity === undefined) {
    identity = ++nextProofIdentity;
    proofIdentities.set(proof, identity);
  }
  return identity;
}

/** Only requests with the same validation and projection contract can share a refresh result. */
export function curatorMetaRefreshSourceKey(peerId: string, options: CuratorMetaRefreshOptions): string {
  return JSON.stringify([
    peerId,
    options.ignoreRegistrationBinding === true,
    options.acceptMemberList === true,
    options.expectedCuratorAddress?.toLowerCase() ?? null,
    options.requirePublicDefinition === true,
    options.trustedCuratorPeerId === peerId,
    proofIdentity(options.approvedMember ?? options.memberProof),
  ]);
}
