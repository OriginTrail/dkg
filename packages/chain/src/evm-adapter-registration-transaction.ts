// SPDX-License-Identifier: Apache-2.0
import type { ChainReadOptions } from './chain-adapter.js';
import { numericChainIdOf } from './configured-chain-id.js';
import type { SentContextGraphRegistration } from './context-graph-registration-transaction.js';
import { EVMChainAdapterBase } from './evm-adapter-base.js';
import { settledSoonAfterMajority } from './evm-context-graph-name-hash-batch.js';
import { withRpcRequestContext } from './rpc-request-transport.js';

const READ_TIMEOUT_MS = 60_000;

export class RegistrationTransactionMethods extends EVMChainAdapterBase {
  /**
   * See ContextGraphRegistrationTransactionReader. A second registration rests on this answer, so it
   * takes the chain's own `finalized` block and not `chain.finalityConfirmations`, which is the
   * latest block by default and can still be replaced, together with the transaction that used the
   * nonce. Each endpoint gives block, count and registry on its own. One that has no finalized
   * block, is on another chain or is still before the nonce doesn't count.
   */
  async readFinalizedRegistryPastNonce(
    sent: Pick<SentContextGraphRegistration, 'from' | 'nonce'>,
    options: ChainReadOptions = {},
  ): Promise<{ readonly newestContextGraphId: bigint } | null> {
    await this.init();
    const signal = options.signal ?? AbortSignal.timeout(READ_TIMEOUT_MS);
    signal.throwIfAborted();
    const { providers } = this;
    const expectedChainId = numericChainIdOf(this.chainId);
    const reads = await withRpcRequestContext({ signal }, () => settledSoonAfterMajority(providers.length, async (index) => {
      const provider = await this.validatedRpcEndpoint(providers[index]!).providerForRequest();
      if (expectedChainId !== undefined && BigInt((await provider.getNetwork()).chainId) !== expectedChainId) return null;
      const block = await provider.getBlock('finalized');
      if (block === null) return null;
      // The count is the next nonce, so an equal one is still free.
      if (await provider.getTransactionCount(sent.from, block.number) <= sent.nonce) return null;
      const storage = this.rebindContract(this.requireContextGraphStorage(), provider);
      return BigInt(await storage.getLatestContextGraphId({ blockTag: block.number }));
    }));
    signal.throwIfAborted();
    const newest = reads.flatMap((read) => read.status === 'fulfilled' && read.value !== null ? [read.value] : []);
    if (newest.length <= providers.length / 2) return null;
    return { newestContextGraphId: newest.reduce((highest, id) => (id > highest ? id : highest)) };
  }
}
