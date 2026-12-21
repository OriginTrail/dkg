/** Proposed search coordinator contracts. Hosts validate all effect boundaries. */
import type { Filters, SearchRequest, SearchResponse } from './contracts.ts';

export type Method = 'bm25' | 'vector';
export type CoordinatorProfile = {
  iri: string;
  digest: string;
  discoverySelector: string;
  discoveryQueryIri: string;
  corpus: string;
  projectionDigest: string;
  snapshotPublisher: string;
  trustedProviders: string[];
  maxSnapshotAgeMs: number;
  maxResultLimit: number;
  candidateLimit: number;
  rrfK: number;
  channels: Array<{
    method: Method;
    manifestDigest: string;
    weight: number;
    maxChargeWei: string;
  }>;
};
export type CoordinatorInput = {
  text: string;
  filters: Filters;
  limit: number;
  // Resolved by the authenticated bridge from the approved profile, not caller authority.
  profile: CoordinatorProfile;
};
export type ProviderCandidate = {
  method: Method;
  provider: string;
  serviceId: string;
  offerIri: string;
  manifestDigest: string;
  corpus: string;
  projectionDigest: string;
  snapshotPublisher: string;
  snapshotSequence: number;
  snapshotRef: string;
};
export type MarketplaceSearchCall = {
  profileIri: string;
  profileDigest: string;
  target: ProviderCandidate;
  inputs: SearchRequest;
  maxChargeWei: string;
};
export type CallEvidence = {
  callId: string;
  receiptRef: string;
  chargedWei: string;
};
export type MarketplaceSearchOutcome =
  | { status: 'succeeded'; response: SearchResponse; evidence: CallEvidence }
  | { status: 'rejected'; code: 'INDEX_NOT_READY' | 'OFFER_CHANGED' | 'NOT_AUTHORIZED' | 'BUDGET_EXCEEDED' }
  | { status: 'failed'; code: 'EXECUTION_FAILED' | 'INVALID_OUTPUT'; evidence: CallEvidence };
// Unknown after dispatch is a host reconciliation condition, not a safe failure value.
export type ChannelReport = {
  method: Method;
  status: 'succeeded' | 'rejected' | 'failed' | 'unavailable';
  code?: string;
  evidence?: CallEvidence;
};
