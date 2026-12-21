import type { Filters } from './contracts.js';
import type { ChannelReport, MarketplaceSearchOutcome } from './coordinator-contracts.js';
import type { run as fuse } from './programs/rrf.js';

export type SearchInput = { text: string; limit: number; filters: Filters };
export type SearchResult = ReturnType<typeof fuse> & {
  status: 'succeeded' | 'failed';
  mode?: 'bm25' | 'vector' | 'hybrid';
  code?: string;
  channels: ChannelReport[];
  requestedLimit: number;
  executionIri: string;
  candidatePoolSize: number;
};

export function validText(text: unknown): text is string {
  return typeof text === 'string' && text.trim().length > 0 && Buffer.byteLength(text, 'utf8') <= 4096;
}

type Rejected = Extract<MarketplaceSearchOutcome, { status: 'rejected' }>;
export class BeforeDispatch extends Error {
  constructor(readonly code: Rejected['code']) {
    super(code);
  }
  outcome(): Rejected {
    return { status: 'rejected', code: this.code };
  }
}

// Only these gateway responses prove there was no paid dispatch. A generic
// 503, seller_unreachable or bad_receipt can still represent a billable call.
export function refusal(status: number, body: unknown): BeforeDispatch | undefined {
  const problem = (body as { error?: { type?: string; code?: string } } | null)?.error;
  if (problem?.type !== 'marketplace') return;
  switch (status + ' ' + problem.code) {
    case '503 no_seller':
    case '404 unknown_service':
      return new BeforeDispatch('OFFER_CHANGED');
    case '503 gateway_busy':
    case '503 epoch_ending':
    case '429 budget_busy':
      return new BeforeDispatch('INDEX_NOT_READY');
    case '402 no_subscription':
    case '402 soft_ceiling':
    case '402 key_budget':
      return new BeforeDispatch('BUDGET_EXCEEDED');
    case '401 service_not_allowed':
      return new BeforeDispatch('NOT_AUTHORIZED');
  }
}
