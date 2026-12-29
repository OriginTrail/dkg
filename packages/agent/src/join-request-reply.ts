// SPDX-License-Identifier: Apache-2.0

/**
 * What a curator's node means when it does not take a join request. The answer to a request that has just been sent
 * and the one to a copy from the outbox are read here alike.
 */

import { jobFailureReason } from '@origintrail-official/dkg-publisher';

/** The answer to a join request, as another node wrote it: nothing in it is certain. */
export interface JoinRequestReply {
  readonly ok?: unknown;
  readonly alreadyMember?: unknown;
  readonly autoApproved?: unknown;
  readonly error?: unknown;
  /** The request that the curator rejected before, when that is why it is refused. Earlier versions leave it out. */
  readonly rejectedGeneration?: unknown;
}

/**
 * - `rejected`: the curator has decided against this very request.
 * - `refused`: it was not taken, for instance because of a limit or a chain that did not answer. That decides nothing.
 */
export type JoinRequestVerdict = 'rejected' | 'refused';

export interface JoinRequestRefusal {
  readonly verdict: JoinRequestVerdict;
  /** The other node's text, cleaned and bounded; empty when it gave none. */
  readonly reason: string;
}

export function joinRequestRefusal(
  { error, rejectedGeneration }: JoinRequestReply, requestGeneration: string,
): JoinRequestRefusal {
  return {
    verdict: rejectedGeneration === requestGeneration ? 'rejected' : 'refused',
    reason: typeof error === 'string' ? jobFailureReason(error) : '',
  };
}
