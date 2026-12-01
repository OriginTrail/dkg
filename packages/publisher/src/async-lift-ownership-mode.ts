import { asyncAdmissionUsage } from '@origintrail-official/dkg-core';
import type { PersistedLiftJob } from './lift-job.js';
import { isHeldForChainProof } from './async-lift-retry-disposition.js';
import { liftJobCheckedSigner } from './async-lift-publisher-utils.js';

export type LiftJobOwnershipMode = 'released' | 'lease-bound' | 'proof-bound';

/** The single lifecycle policy for whether and how a job owns its signing wallet. */
export function classifyLiftJobOwnershipMode(job: PersistedLiftJob): LiftJobOwnershipMode {
  switch (job.status) {
    case 'accepted':
    case 'finalized':
      return 'released';
    case 'claimed':
    case 'validated':
      return 'lease-bound';
    case 'broadcast':
    case 'included':
      return 'proof-bound';
    case 'failed':
      if (!isHeldForChainProof(job)) return 'released';
      // A legacy/incomplete held failure can prove that some transaction existed without naming
      // its signer. It may keep the current claim only by lease; expiry cannot be ignored until
      // durable evidence binds the transaction to this wallet.
      return liftJobCheckedSigner(job) ? 'proof-bound' : 'lease-bound';
    default: {
      const exhaustive: never = job;
      return exhaustive;
    }
  }
}

/** Protect usage accounting for the entire ambiguous write, including reads that begin during it. */
export async function withLiftWalletProofWrite<T>(job: PersistedLiftJob, atMs: number, write: () => Promise<T>): Promise<T> {
  if (!job.claim || classifyLiftJobOwnershipMode(job) !== 'proof-bound') return await write();
  const finish = asyncAdmissionUsage.beginLiftWalletWrite(job.claim.walletId, atMs);
  try { return await write(); } finally { finish(); }
}
