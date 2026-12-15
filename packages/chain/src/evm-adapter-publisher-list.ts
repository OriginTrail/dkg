// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 calls on ContextGraphs 10.1.0 (a PCA only pays; each context
 * graph names its own publishers). Kept apart from
 * evm-adapter-context-graph.ts, which the file-size ratchet does not let grow.
 *
 * Every call works against both facades: on a facade before 10.1.0 the
 * selector is absent, which is deterministic on every endpoint, so it is
 * neither failed over nor retried, and the call answers `undefined`. A revert
 * without data counts as "absent" only once the facade's bytecode confirms it
 * (`contextGraphsMethodAbsent`); otherwise it is a retryable chain read failure.
 */
import { ethers, type Contract } from 'ethers';
import type { TxResult } from './chain-adapter.js';
import { EVMChainAdapterBase } from './evm-adapter-base.js';
import { isRpcEndpointFailoverEligible } from './evm-adapter-rpc.js';
import {
  contextGraphsCallFailedError,
  contextGraphsMethodAbsent,
  isAbsentContractViewError,
  isPreSendCallFailure,
  isRevertWithoutData,
  type ContextGraphsPublisherListMethod,
} from './context-graph-author-gate.js';
import {
  ContextGraphOwnerNotHeldError,
  InvalidContextGraphPublishersError,
  normalizeContextGraphPublishers,
  publisherListUnsupportedError,
  type ContextGraphPublisherListChange,
} from './context-graph-publisher-list.js';
import { isNonexistentContextGraphStorageRevert } from './evm-context-graph-storage-enumeration.js';

export class PublisherListMethods extends EVMChainAdapterBase {
  /**
   * The author gate (`ContextGraphs.isAuthorizedAuthor`); see
   * `ContextGraphAuthorGate` in context-graph-author-gate.ts. One eth_call per
   * endpoint asked: a `false` is asked again on the other configured endpoints
   * and stands only when they all answer `false`, because an endpoint behind
   * the chain answers `false` for a graph, a list change or a transfer it has
   * not seen yet.
   */
  async isAuthorizedAuthor(contextGraphId: bigint, author: string): Promise<boolean | undefined> {
    return this.readContextGraphAuthorGate(contextGraphId, author, true);
  }

  /**
   * Whether the deployed ContextGraphs keeps publisher lists (10.1.0 on); see
   * `ContextGraphPublisherList` in context-graph-publisher-list.ts. Asks the
   * author gate about the zero address, which 10.1.0 answers `false` at once
   * and an older facade cannot answer at all. One eth_call, not cached:
   * registrations are rare, and the answer changes at the switch. Rejects,
   * retryably, when the chain cannot be read.
   */
  async supportsContextGraphPublisherList(): Promise<boolean> {
    return (await this.readContextGraphAuthorGate(0n, ethers.ZeroAddress, false)) !== undefined;
  }

  /** `ContextGraphs.isAuthorizedAuthor`; with `askOthersOnFalse`, a `false` is checked on the other endpoints. */
  protected async readContextGraphAuthorGate(
    contextGraphId: bigint,
    author: string,
    askOthersOnFalse: boolean,
  ): Promise<boolean | undefined> {
    await this.init();
    const contextGraphs = this.contracts.contextGraphs;
    if (!contextGraphs) return undefined;
    const normalized = ethers.getAddress(author);
    try {
      const allowed: boolean = await this.readContractWith(
        contextGraphs,
        'contextGraphs.isAuthorizedAuthor',
        (c) => c.isAuthorizedAuthor(contextGraphId, normalized),
        {
          isRetryable: (err) => isRpcEndpointFailoverEligible(err) && !isAbsentContractViewError(err),
          ...(askOthersOnFalse ? { isEmptyResult: (value: unknown) => value === false } : {}),
        },
      );
      return Boolean(allowed);
    } catch (err) {
      if (await this.contextGraphsLacks(contextGraphs, 'isAuthorizedAuthor', err)) return undefined;
      throw isRevertWithoutData(err) ? contextGraphsCallFailedError('isAuthorizedAuthor', err) : err;
    }
  }

  /** Whether `err`, from calling `method`, proves the deployed ContextGraphs lacks it; see `contextGraphsMethodAbsent`. */
  protected contextGraphsLacks(
    contextGraphs: Contract,
    method: ContextGraphsPublisherListMethod,
    err: unknown,
  ): Promise<boolean> {
    return contextGraphsMethodAbsent(this, contextGraphs, method, err, (address) =>
      this.readProvider('contextGraphs.getCode', (provider) => provider.getCode(address)));
  }

  /**
   * `ContextGraphs.getPublishers`; see `ContextGraphPublisherListAdmin` in
   * context-graph-publisher-list.ts. One eth_call; `undefined` before 10.1.0.
   */
  async getContextGraphPublishers(contextGraphId: bigint): Promise<string[] | undefined> {
    await this.init();
    const contextGraphs = this.contracts.contextGraphs;
    if (!contextGraphs) return undefined;
    try {
      const publishers: readonly string[] = await this.readContractWith(
        contextGraphs,
        'contextGraphs.getPublishers',
        (c) => c.getPublishers(contextGraphId),
        { isRetryable: (err) => isRpcEndpointFailoverEligible(err) && !isAbsentContractViewError(err) },
      );
      return publishers.map((address) => ethers.getAddress(address));
    } catch (err) {
      if (await this.contextGraphsLacks(contextGraphs, 'getPublishers', err)) return undefined;
      throw isRevertWithoutData(err) ? contextGraphsCallFailedError('getPublishers', err) : err;
    }
  }

  /**
   * `ContextGraphs.addPublishers` or `removePublishers`, sent by the pool
   * wallet that owns the graph NFT; see `ContextGraphPublisherListAdmin`. One
   * eth_call for the owner, then the transaction.
   */
  async changeContextGraphPublishers(
    contextGraphId: bigint,
    change: ContextGraphPublisherListChange,
    publishers: readonly string[],
  ): Promise<TxResult> {
    await this.init();
    const contextGraphs = this.contracts.contextGraphs;
    if (!contextGraphs) throw new Error('ContextGraphs contract not deployed.');
    const list = normalizeContextGraphPublishers(publishers);
    if (list.length === 0) {
      throw new InvalidContextGraphPublishersError('publishers must name at least one address.');
    }
    const { owner, signer } = await this.contextGraphOwnerWallet(contextGraphId).catch((err: unknown) => {
      if (!isNonexistentContextGraphStorageRevert(err, contextGraphId)) throw err;
      throw new Error(`Context graph ${contextGraphId} does not exist on chain.`);
    });
    if (!signer) throw new ContextGraphOwnerNotHeldError(contextGraphId, owner);
    const method = change === 'add' ? 'addPublishers' : 'removePublishers';
    let receipt: ethers.TransactionReceipt;
    try {
      receipt = await this.sendContractTransaction(
        contextGraphs,
        method,
        [contextGraphId, list],
        signer,
        `${change} context graph publishers`,
      );
    } catch (err) {
      if (await this.contextGraphsLacks(contextGraphs, method, err)) throw publisherListUnsupportedError();
      // A revert without data from the gas estimate: nothing was sent.
      throw isRevertWithoutData(err) && isPreSendCallFailure(err) ? contextGraphsCallFailedError(method, err) : err;
    }
    return {
      hash: receipt.hash,
      blockNumber: receipt.blockNumber,
      txIndex: receipt.index,
      success: receipt.status === 1,
    };
  }
}
