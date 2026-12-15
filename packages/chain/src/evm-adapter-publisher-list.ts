// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 calls on ContextGraphs 10.1.0 (a PCA only pays; each context
 * graph names its own publishers). Kept apart from
 * evm-adapter-context-graph.ts, which the file-size ratchet does not let grow.
 *
 * Every call works against both facades: on a facade before 10.1.0 the
 * selector is absent, which is deterministic on every endpoint, so it is
 * neither failed over nor retried, and the call answers `undefined`. A revert
 * without data, or an empty result, counts as "absent" only once the facade's
 * bytecode confirms it (`contextGraphsMethodAbsent`). Otherwise the endpoint
 * failed the call: ethers reads any JSON-RPC error on eth_call as a revert
 * without data, and an endpoint that has not seen the deployment returns
 * nothing. So a read asks the other endpoints, and fails retryably when none
 * answers.
 */
import { ethers, type Contract } from 'ethers';
import type { TxResult } from './chain-adapter.js';
import { EVMChainAdapterBase } from './evm-adapter-base.js';
import { isRpcEndpointFailoverEligible } from './evm-adapter-rpc.js';
import {
  contextGraphsCallFailedError,
  contextGraphsMethodAbsent,
  isAbsentContractViewError,
  isEmptyCallResult,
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

/** A call that failed without revert data or returned nothing: on a facade that has the method, the endpoint failed it. */
function isEmptyCallFailure(err: unknown): boolean {
  return isRevertWithoutData(err) || isEmptyCallResult(err);
}

export class PublisherListMethods extends EVMChainAdapterBase {
  /**
   * The author gate (`ContextGraphs.isAuthorizedAuthor`); see
   * `ContextGraphAuthorGate` in context-graph-author-gate.ts. A `false` is
   * asked again on the other configured endpoints and stands only when they all
   * answer `false`, because an endpoint behind the chain answers `false` for a
   * graph, a list change or a transfer it has not seen yet.
   */
  async isAuthorizedAuthor(contextGraphId: bigint, author: string): Promise<boolean | undefined> {
    return this.readContextGraphAuthorGate(contextGraphId, author, true);
  }

  /**
   * Whether the deployed ContextGraphs keeps publisher lists (10.1.0 on); see
   * `ContextGraphPublisherList` in context-graph-publisher-list.ts. Asks the
   * author gate about the zero address, which 10.1.0 answers `false` at once
   * and an older facade cannot answer at all. Not cached: registrations are
   * rare, and the answer changes at the switch. Rejects, retryably, when the
   * chain cannot be read.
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
    const normalized = ethers.getAddress(author);
    const allowed = await this.readContextGraphsView<boolean>(
      'isAuthorizedAuthor',
      (c) => c.isAuthorizedAuthor(contextGraphId, normalized),
      askOthersOnFalse ? (value) => value === false : undefined,
    );
    return allowed === undefined ? undefined : Boolean(allowed);
  }

  /**
   * A ContextGraphs view that 10.1.0 added; `undefined` on an older facade. A
   * revert without data or an empty result does not move the read to the next
   * endpoint, as an older facade answers so from every endpoint. When the
   * bytecode shows the method is there, the endpoint failed the call: with
   * more than one endpoint the read runs again, now moving on past such an
   * answer, so the endpoint that failed may be asked once more.
   */
  protected async readContextGraphsView<T>(
    method: ContextGraphsPublisherListMethod,
    call: (contextGraphs: Contract) => Promise<T>,
    isEmptyResult?: (value: unknown) => boolean,
  ): Promise<T | undefined> {
    await this.init();
    const contextGraphs = this.contracts.contextGraphs;
    if (!contextGraphs) return undefined;
    const read = (askOthersOnEmptyFailure: boolean) => this.readContractWith(contextGraphs, `contextGraphs.${method}`, call, {
      isRetryable: (err) =>
        (askOthersOnEmptyFailure && isEmptyCallFailure(err)) ||
        (isRpcEndpointFailoverEligible(err) && !isAbsentContractViewError(err)),
      ...(isEmptyResult ? { isEmptyResult } : {}),
    });
    try {
      return await read(false);
    } catch (err) {
      if (await this.contextGraphsLacks(contextGraphs, method, err)) return undefined;
      if (!isEmptyCallFailure(err)) throw err;
      if (this.rpcUrls.length < 2) throw contextGraphsCallFailedError(method, err);
      return read(true);
    }
  }

  /** Whether `err`, from calling `method`, proves the deployed ContextGraphs lacks it; see `contextGraphsMethodAbsent`. */
  protected contextGraphsLacks(
    contextGraphs: Contract,
    method: ContextGraphsPublisherListMethod,
    err: unknown,
  ): Promise<boolean> {
    return contextGraphsMethodAbsent(this, contextGraphs, method, err, (address) =>
      // An endpoint that has not seen the deployment answers `0x`, so the others are asked.
      this.readProvider('contextGraphs.getCode', (provider) => provider.getCode(address), {
        isEmptyResult: (code) => !code || code === '0x',
      }));
  }

  /**
   * `ContextGraphs.getPublishers`; see `ContextGraphPublisherListAdmin` in
   * context-graph-publisher-list.ts. `undefined` before 10.1.0.
   */
  async getContextGraphPublishers(contextGraphId: bigint): Promise<string[] | undefined> {
    const publishers = await this.readContextGraphsView<readonly string[]>(
      'getPublishers',
      (c) => c.getPublishers(contextGraphId),
    );
    return publishers?.map((address) => ethers.getAddress(address));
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
