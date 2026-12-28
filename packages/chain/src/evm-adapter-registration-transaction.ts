// SPDX-License-Identifier: Apache-2.0
import { ethers, type Contract } from 'ethers';
import type { ChainReadOptions } from './chain-adapter.js';
import { numericChainIdOf } from './configured-chain-id.js';
import { beforeReplacement, runBeforeBroadcast, type BeforeRegistrationBroadcast, type SentContextGraphRegistration, type SentContextGraphRegistrationCall } from './context-graph-registration-transaction.js';
import { EVMChainAdapterBase } from './evm-adapter-base.js';
import { MAX_STUCK_TRANSACTION_DEADLINE_RENEWALS } from './stuck-transaction-recovery.js';
import { explainOutOfGasRevert } from './evm-adapter-rpc.js';
import { applyTransactionFeeCap } from './evm-fee-cap.js';
import { priceEip1559Fees, readSuggestedPriorityFee, replacementFees, replacementTransactionRequest, signedEip1559Fees } from './evm-fee-policy.js';
import { settledSoonAfterMajority } from './evm-context-graph-name-hash-batch.js';
import { withRpcRequestContext } from './rpc-request-transport.js';

const READ_TIMEOUT_MS = 60_000;

const LABEL = 'create on-chain context graph';

/** A registration that already offers this many times the fees of one signed now is not raised further. */
const MAX_FEES_OVER_MARKET = 3n;

/** The id in the receipt of a registration. */
export function createdContextGraphId(storage: Contract | undefined, receipt: ethers.TransactionReceipt): bigint | undefined {
  for (const log of receipt.logs) {
    try {
      const parsed = storage!.interface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed?.name === 'ContextGraphCreated') return BigInt(parsed.args.contextGraphId);
    } catch { /* not this contract */ }
  }
  return undefined;
}

/**
 * The arguments of a registration in a transaction, or `undefined` when it isn't one: `createContextGraph`,
 * or `createContextGraphWithPublishers` (ContextGraphs >= 10.1.0), which also names the publisher list and
 * whose PCA id only sponsors the graph.
 */
function sentRegistrationCall(contextGraphs: Contract, data: string): SentContextGraphRegistrationCall | undefined {
  try {
    const [participantAgents, , accessPolicy, publishPolicy, , publishAuthorityAccountId, nameHash] = contextGraphs.interface.decodeFunctionData('createContextGraph', data);
    return { nameHash, accessPolicy: Number(accessPolicy), publishPolicy: Number(publishPolicy), publishAuthorityAccountId, participantAgents: [...participantAgents] };
  } catch { /* not the seven-argument call */ }
  try {
    const [call] = contextGraphs.interface.decodeFunctionData('createContextGraphWithPublishers', data);
    return {
      nameHash: call.nameHash, accessPolicy: Number(call.accessPolicy), publishPolicy: Number(call.publishPolicy),
      publishAuthorityAccountId: call.sponsorAccountId, participantAgents: [...call.participantAgents], publishers: [...call.publishers],
    };
  } catch {
    return undefined;
  }
}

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
  /**
   * See ContextGraphRegistrationTransactionReader. Nothing is prepared, estimated or approved here:
   * the signed bytes fix the nonce, also at an endpoint that still counts the first transaction, and
   * the deposit was approved before them. The receipt wait raises the fees at the same nonce.
   *
   * The wallet's other writes wait meanwhile, so one receipt timeout is all it gets, renewals
   * included. While a transaction before it is missing it can't be mined at all: then it is only
   * sent, and the next write of the wallet fills the gap.
   */
  async resendContextGraphRegistration(
    sent: SentContextGraphRegistration,
    beforeBroadcast: BeforeRegistrationBroadcast,
    requireCurrent: (call: SentContextGraphRegistrationCall | undefined) => Promise<void>,
  ): Promise<bigint | undefined> {
    await this.init();
    const { signer } = this;
    const tx = ethers.Transaction.from(sent.signedTx);
    if (tx.from !== ethers.getAddress(signer.address)) throw new Error(`this node registers with the wallet ${signer.address} now`);
    // The registry behind an earlier contract is not the one that is looked up afterwards.
    if (tx.to !== ethers.getAddress(await this.contracts.contextGraphs!.getAddress())) throw new Error('registrations go to another contract now');
    const { nonce } = tx;
    const receipt = await this.withSerializedSignerWrite(signer, async ({ markProgress }) => {
      if (this.sentNonces.usedByAnother(signer.address, nonce, tx.data)) throw new Error(`another transaction of this node has nonce ${nonce}`);
      const stillCurrent = () => requireCurrent(sentRegistrationCall(this.contracts.contextGraphs!, tx.data));
      // Asked before a version is kept, so that none is kept in vain, and again right before it is sent.
      const keep: BeforeRegistrationBroadcast = async (signed) => { await stillCurrent(); await beforeBroadcast(signed); };
      const { signedTx, txHash, nextNonce, maxReplacements } = await this.pricedForNow(sent.signedTx, keep);
      await stillCurrent();
      this.unminedSpends.record(signer.address, { to: tx.to, nonce }, ethers.MaxUint256);
      await this.broadcastSignedTransactionWithRetries(signedTx, txHash, LABEL);
      if (nextNonce < nonce) throw new Error(`it has nonce ${nonce}, and the wallet's transaction with nonce ${nextNonce} has to be mined before it`);
      this.sentNonces.acceptedRegistration(signer.address, nonce, tx.data);
      const waitMs = Math.ceil(this.receiptTimeoutMs / (1 + MAX_STUCK_TRANSACTION_DEADLINE_RENEWALS));
      const recovery = this.createStuckTransactionRecovery({
        signer, signedTx, txHash, nonce, label: LABEL, maxReplacements,
        beforeBroadcast: beforeReplacement(async (signed) => { await keep(signed); await stillCurrent(); }, signer.address), onReplaced: markProgress,
      }, waitMs);
      return this.unminedSpends.settledBy(signer.address, nonce, this.waitForReceiptWithFailover(txHash, LABEL, recovery, waitMs))
        .catch(explainOutOfGasRevert(signedTx));
    }, 'send a context graph registration again').finally(() => this.contextGraphAuthorityIndex?.dropProjections());
    return createdContextGraphId(this.contracts.contextGraphStorage, receipt);
  }

  /**
   * The transaction as it is, or with other fees: higher ones when the base fee has left it behind and
   * endpoints may refuse it, and lower ones when it offers more than the node's fee limit allows now.
   */
  private async pricedForNow(signedTx: string, beforeBroadcast: BeforeRegistrationBroadcast): Promise<{
    signedTx: string; txHash: string; /** The wallet's next nonce on chain. */ nextNonce: number; maxReplacements?: number;
  }> {
    const fees = signedEip1559Fees(signedTx);
    const limit = this.maxFeePerGasWei;
    // Only an EIP-1559 transaction is signed with other fees.
    const { gasPrice } = ethers.Transaction.from(signedTx);
    if (fees === undefined && limit !== undefined && gasPrice !== null && gasPrice > limit) {
      throw new Error(`it offers a gas price of ${gasPrice} wei, and chain.maxFeePerGasWei allows ${limit}. Raise that limit to send it`);
    }
    const overLimit = fees !== undefined && limit !== undefined && fees.maxFeePerGas > limit;
    const { baseFeePerGas, tip, nextNonce } = await this.readTipProvider('registration fee', async (provider) => ({
      baseFeePerGas: (await provider.getBlock('latest'))?.baseFeePerGas ?? 0n, tip: await readSuggestedPriorityFee(provider),
      nextNonce: await provider.getTransactionCount(this.signer.address, 'latest'),
    }));
    const market = priceEip1559Fees({ baseFeePerGas, suggestedPriorityFeePerGas: tip, floor: this.feeFloor });
    // Every try starts from the version of the last one, so without a limit the fees would add up.
    const enough = fees !== undefined && fees.maxFeePerGas >= market.maxFeePerGas * MAX_FEES_OVER_MARKET
      && fees.maxPriorityFeePerGas >= market.maxPriorityFeePerGas * MAX_FEES_OVER_MARKET;
    if (fees === undefined || (!overLimit && fees.maxFeePerGas >= baseFeePerGas)) {
      return { signedTx, txHash: ethers.keccak256(signedTx), nextNonce, ...(enough ? { maxReplacements: 0 } : {}) };
    }
    // The nonce stays the same, so at most one of the versions is mined, whichever fees it has.
    const request = replacementTransactionRequest(signedTx, overLimit ? fees : replacementFees(fees, market));
    const signed = await this.signPreparedTransaction({
      signer: this.signer,
      transaction: limit === undefined ? request : applyTransactionFeeCap(request, limit, baseFeePerGas),
    });
    await runBeforeBroadcast(beforeBroadcast, { ...signed, from: this.signer.address });
    return { ...signed, nextNonce };
  }
}
