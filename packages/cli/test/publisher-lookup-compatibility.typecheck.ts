// SPDX-License-Identifier: Apache-2.0
import type { AsyncLiftChainCheckOutcome, LiftJobRetryBlocker } from '@origintrail-official/dkg-publisher';

// A pre-existing SDK consumer can still handle every possible check outcome.
const labels: Record<AsyncLiftChainCheckOutcome, string> = {
  recovered: 'recovered', reverted: 'reverted', unrecognized: 'unrecognized',
  'pending-mempool': 'pending', 'pending-awaiting-confirmation': 'confirming',
  'not-found': 'absent', inconclusive: 'unknown', 'rpc-unavailable': 'offline',
  'absence-unproven': 'unproven', deadline: 'late', error: 'failed',
};
void labels;

interface ClientBlocker extends LiftJobRetryBlocker { readonly requestKey?: string }
type Runtime = import('../src/publisher-runner.js').PublisherRuntime;
declare const members: Pick<Runtime,
  'runner' | 'publisher' | 'control' | 'checkVmUpdateAuthor' | 'walletIds' | 'wallets' | 'stop' | 'drainRpcUsage'>;
const legacy = {
  ...members,
  canSettleHeldJob: (_walletId: string, _kind: 'create' | 'update' | undefined): boolean => true,
};
const ready: import('../src/daemon/plugin-api.js').RequestContext['publisherState'] = {
  runtime: legacy, availability: { available: true },
};
const client: ClientBlocker = { code: 'chain_recheck_pending', summary: '' };
const answer: boolean = ready.runtime!.canSettleHeldJob('signer', 'create');
void answer;
void client;
