// SPDX-License-Identifier: Apache-2.0

/** Shares that carry their author's own statement (`share-author-statement.ts` in the publisher), as the agent makes and takes them. */

import { createOperationContext } from '@origintrail-official/dkg-core';
import type { ShareStatementTerms } from '@origintrail-official/dkg-publisher';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import { EXTERNAL_STATEMENT_PAUSE_MS, signShareStatement } from './share-statement-signer.js';

export class ProvenShareMethods extends DKGAgentBase {
  /** The statement of a share that this node makes, signed as the asset's author, or nothing. Never throws. */
  async signShareStatement(this: DKGAgent, terms: ShareStatementTerms): Promise<Uint8Array | undefined> {
    return signShareStatement({
      deploymentId: this.chain?.deploymentId,
      authors: this.config?.authorSigners,
      keyOnNode: (address) => this.getCustodialAgentPrivateKey(address),
      onPause: (reason) => this.log.warn(
        createOperationContext('share', terms.shareOperationId),
        `The external signer gave no author statement for a share: ${reason}. `
          + `Shares go out without one for the next ${EXTERNAL_STATEMENT_PAUSE_MS / 60_000} minutes`,
      ),
    }, terms);
  }
}
