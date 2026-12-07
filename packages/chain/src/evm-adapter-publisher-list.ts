// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 calls on ContextGraphs 10.1.0 (a PCA only pays; each context
 * graph names its own publishers). Kept apart from
 * evm-adapter-context-graph.ts, which the file-size ratchet does not let grow.
 *
 * Every call works against both facades: on a facade before 10.1.0 the
 * selector is absent, which is deterministic on every endpoint, so it is
 * neither failed over nor retried, and the call answers `undefined`.
 */
import { ethers } from 'ethers';
import { EVMChainAdapterBase } from './evm-adapter-base.js';
import { isRpcEndpointFailoverEligible } from './evm-adapter-rpc.js';
import { isAbsentContractViewError } from './context-graph-author-gate.js';

export class PublisherListMethods extends EVMChainAdapterBase {
  /**
   * The author gate (`ContextGraphs.isAuthorizedAuthor`); see
   * `ContextGraphAuthorGate` in context-graph-author-gate.ts. One eth_call.
   */
  async isAuthorizedAuthor(contextGraphId: bigint, author: string): Promise<boolean | undefined> {
    await this.init();
    const contextGraphs = this.contracts.contextGraphs;
    if (!contextGraphs) return undefined;
    const normalized = ethers.getAddress(author);
    try {
      const allowed: boolean = await this.readContractWith(
        contextGraphs,
        'contextGraphs.isAuthorizedAuthor',
        (c) => c.isAuthorizedAuthor(contextGraphId, normalized),
        { isRetryable: (err) => isRpcEndpointFailoverEligible(err) && !isAbsentContractViewError(err) },
      );
      return Boolean(allowed);
    } catch (err) {
      if (isAbsentContractViewError(err)) return undefined;
      throw err;
    }
  }
}
