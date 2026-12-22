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
declare const legacy: import('../src/publisher-runner.js').PublisherRuntime;
const ready: import('../src/daemon/plugin-api.js').RequestContext['publisherState'] = {
  runtime: legacy, availability: { available: true },
};
const client: ClientBlocker = { code: 'chain_recheck_pending', summary: '' };
void ready;
void client;
