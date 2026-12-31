// SPDX-License-Identifier: Apache-2.0

import { WorkspaceAgentEncryptionKeyMissingError } from '@origintrail-official/dkg-publisher';

/**
 * The recipient-key failure a sender reports once this attempt's fetch is over:
 * why the keys are unknown and what gets them here (#2849). `searchUnfinished`
 * tells whether a later attempt can still find them.
 */
export function withMemberKeyHint(
  error: WorkspaceAgentEncryptionKeyMissingError,
  searchUnfinished: boolean,
): WorkspaceAgentEncryptionKeyMissingError {
  const { agentAddresses } = error;
  const one = agentAddresses.length === 1;
  return new WorkspaceAgentEncryptionKeyMissingError(
    agentAddresses,
    `${new WorkspaceAgentEncryptionKeyMissingError(agentAddresses).message}: this node has neither `
      + (one ? 'a join request from the agent nor its profile.' : 'join requests from these agents nor their profiles.')
      + ' Check that the allowlist uses DKG agent addresses. A wallet address alone cannot receive encrypted shares. '
      + (one ? 'Have the member' : 'Have each member')
      + ' join through an invite, or retry once '
      + (one ? 'its profile has' : 'their profiles have')
      + ' reached this node (profiles are re-published about every 20 minutes).',
    searchUnfinished,
  );
}
