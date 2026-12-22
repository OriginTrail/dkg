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

// @ts-expect-error A missing adapter is a configuration diagnostic, never a pending check.
const invalid: LiftJobRetryBlocker = { code: 'chain_recheck_pending', summary: '', lookupUnavailable: 'wallet-adapter-missing' };
void invalid;
