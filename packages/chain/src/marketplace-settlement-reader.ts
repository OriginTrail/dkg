// SPDX-License-Identifier: Apache-2.0
import { Contract, toQuantity, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';
import { isChainRpcTransportError } from './chain-rpc-transport-error.js';
import { isRetryableRpcError } from './evm-adapter-rpc.js';
import { collectEvmErrorText, isEvmBlockUnavailableError } from './evm-error-text.js';
import {
  SettlementChanged, type SettlementBlock, type SettlementRead, type SettlementReference, type SettlementSource, type SettlementView,
} from './marketplace.js';

type Read = <T>(label: string, work: (provider: JsonRpcProvider) => Promise<T>, opts?: import('./rpc-failover-client.js').ReadOpts) => Promise<T>;

type Send = (label: string, tx: { to: string; data: string }) => Promise<string>;

/** Resolve storage through the active settlement, even during a Hub rotation. */
async function resolveLedger(hubAddress: string, send: Send) {
  const call = async (contract: Contract, method: string, args: unknown[]) => {
    const tx = { to: await contract.getAddress(), data: contract.interface.encodeFunctionData(method, args) };
    const label = method === 'getContractAddress' ? 'Hub.getContractAddress(QueryInferenceSettlement)'
      : method === 'budgetLeft' || method === 'queryInferenceStorage'
        ? 'queryInferenceSettlement.' + method : 'queryInferenceStorage.' + method;
    const result = await send(label, tx);
    return contract.interface.decodeFunctionResult(method, result)[0];
  };
  const hub = new Contract(hubAddress, loadAbi('Hub'));
  const address = await call(hub, 'getContractAddress', ['QueryInferenceSettlement']);
  const settlement = new Contract(address, loadAbi('QueryInferenceSettlement'));
  const bound = await call(settlement, 'queryInferenceStorage', []);
  const storage = new Contract(bound, loadAbi('QueryInferenceStorage'));
  return {
    storage: String(bound),
    checkBinding: async () => {
      if (await call(hub, 'getContractAddress', ['QueryInferenceSettlement']) !== address) {
        throw new SettlementChanged('Active settlement changed');
      }
      if (await call(settlement, 'queryInferenceStorage', []) !== bound) {
        throw new SettlementChanged('Settlement storage changed');
      }
    },
    budgetLeft: async (id: string, index: number) => BigInt(await call(settlement, 'budgetLeft', [id, index])),
    budgetUsed: async (id: string, index: number) => BigInt(await call(storage, 'budgetUsed', [id, index])),
    nonceWord: async (id: string, seller: bigint, word: bigint) =>
      BigInt(await call(storage, 'nonceWord', [id, seller, word])),
  };
}

export async function liveSettlementBalances(hubAddress: string, read: Read) {
  const { budgetLeft, budgetUsed, checkBinding } = await resolveLedger(hubAddress,
    (label, tx) => read(label, provider => provider.send('eth_call', [tx, 'latest'])));
  const guarded = (method: typeof budgetLeft) => async (id: string, index: number) => {
    await checkBinding();
    const value = await method(id, index);
    await checkBinding();
    return value;
  };
  return { budgetLeft: guarded(budgetLeft), budgetUsed: guarded(budgetUsed) };
}

// JSON-RPC invalid params, including the nested provider error from ethers.
// Do not turn a revert, a reorg or an unrelated transport error into a miss.
function unsupportedReference(error: unknown) {
  const info = error as { code?: unknown; error?: { code?: number }; info?: { error?: { code?: number } } };
  return info?.code === -32602 || info?.error?.code === -32602 || info?.info?.error?.code === -32602;
}

// Geth and Erigon: "hash is not currently canonical". Nethermind: "block is not canonical".
const NOT_CANONICAL = /\bnot (?:currently )?canonical\b/u;

export async function settlementReader(
  hubAddress: string, read: Read, reference: SettlementReference = 'hash', replaced: readonly SettlementBlock[] = [],
): Promise<SettlementView> {
  const tip = await read('getBlock', p => p.getBlock('latest'), { isEmptyResult: block => !block });
  if (!tip?.hash) throw new Error('Settlement block unavailable');
  const hash = tip.hash;
  const block: SettlementBlock = { number: tip.number, hash };
  const height = toQuantity(tip.number);
  const changed = (gone?: SettlementBlock) => new SettlementChanged('Settlement block changed', gone);
  const canonical = async (provider: JsonRpcProvider) => {
    const header = await provider.send('eth_getBlockByNumber', [height, false]);
    if (!header?.hash) return false;
    // A missing header may fail over. A conflicting header invalidates the
    // anchor even if another provider still serves the previous fork.
    if (header.hash !== hash) throw changed(block);
    return true;
  };
  /**
   * What an endpoint answers a call at the block. `null`: it does not have the block. `undefined`: it cannot read there yet.
   * Another may. A refusal says little by itself: by hash, clients refuse a call at a block they replaced, and at one they
   * have yet to take up, each in its own words. The header that the endpoint has at that height tells which it is.
   */
  const callAt = async (provider: JsonRpcProvider, tx: Parameters<Send>[1]): Promise<string | null | undefined> => {
    try {
      return await provider.send('eth_call', [tx, reference === 'number' ? height : { blockHash: hash, requireCanonical: true }]);
    } catch (error) {
      const refuted = NOT_CANONICAL.test(collectEvmErrorText(error));
      if (!refuted) {
        if (unsupportedReference(error)) return undefined;
        // No answer, which says nothing of the block.
        if (isRetryableRpcError(error)) throw error;
      }
      const has = await canonical(provider).catch((failed) => {
        if (failed instanceof SettlementChanged) throw failed;
        return 'unknown' as const;
      });
      if (!has) return null;
      // The words stand where no header came. One that shows the block is from another node at that address: a new look may
      // read there.
      if (refuted) throw changed(has === 'unknown' ? block : undefined);
      if (isEvmBlockUnavailableError(error)) return undefined;
      throw error;
    }
  };
  // A miss is local to this endpoint. Let the RPC client try every provider
  // before abandoning this anchor. What an endpoint answers for a number needs
  // matching headers there both before and after.
  const onThisChain = async <T>(provider: JsonRpcProvider, ask: () => Promise<T>): Promise<T | null> => {
    if (!await canonical(provider)) return null;
    const value = await ask();
    return await canonical(provider) ? value : null;
  };
  const skipMissing = { isEmptyResult: (value: unknown) => value == null };
  /** The hash this chain has at a height up to its own. `undefined`: no endpoint has both that block and this one. */
  const hashAt = async (number: number): Promise<string | undefined> => {
    if (number === tip.number) return hash;
    const header = await read<{ hash?: string } | null>('queryInferenceSettlement.verifyCanonical', provider =>
      onThisChain(provider, () => provider.send('eth_getBlockByNumber', [toQuantity(number), false])), skipMissing);
    return header?.hash;
  };
  // One endpoint may still have a block that another replaced: it would confirm what it reads there, or after it.
  for (const gone of replaced.filter(({ number }) => number <= tip.number)) {
    const there = await hashAt(gone.number);
    if (there === undefined || there === gone.hash) throw changed();
  }
  const { storage, budgetLeft, budgetUsed, nonceWord } = await resolveLedger(hubAddress, async (label, tx) => {
    /** Whether an endpoint has the block, and could not read there: it was not replaced then. */
    let unread = false;
    const result = await read<string | null | undefined>(label, async provider => {
      const answer = reference === 'number' ? await onThisChain(provider, () => callAt(provider, tx)) : await callAt(provider, tx);
      unread ||= answer === undefined;
      return answer;
    }, skipMissing);
    if (result != null) return result;
    // Read by number, a block that no endpoint has any more was replaced.
    if (reference === 'number' && !unread) throw changed();
    throw new Error('No endpoint could read at the settlement block');
  });
  return {
    anchor: { ...block, storage },
    budgetLeft,
    budgetUsed,
    nonceWord,
    follows: async earlier => earlier.storage === storage && earlier.number <= tip.number && await hashAt(earlier.number) === earlier.hash,
    async verifyCanonical() {
      const confirmed = await read('queryInferenceSettlement.verifyCanonical',
        async provider => await canonical(provider) ? true : null, skipMissing);
      if (!confirmed) throw changed();
    },
  };
}

/** A read this kind of reference could not give: no endpoint takes it, or can read at its block. Another kind may. */
class SettlementUnreadable extends Error {}

/**
 * A view whose every failure says what failed: the endpoints, the anchor, or this kind of reference. `settled` ends once
 * every read started has, and throws when one of them found that the anchor changed. That goes for all of them, whichever
 * failed first, and whatever their observer made of it.
 */
async function openView(open: () => Promise<SettlementView>): Promise<{ reader: SettlementView; settled(): Promise<void> }> {
  const started: Array<Promise<void>> = [];
  let changed: SettlementChanged | undefined;
  const classify = async <R>(read: () => Promise<R>): Promise<R> => {
    try {
      return await read();
    } catch (error) {
      // The one that names the block replaced, if any does.
      if (error instanceof SettlementChanged && !changed?.replaced) changed = error;
      if (isChainRpcTransportError(error) || error instanceof SettlementChanged) throw error;
      throw new SettlementUnreadable('Settlement read failed at this reference', { cause: error });
    }
  };
  const classified = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    const answer = classify(() => read(...args));
    started.push(answer.then(() => {}, () => {}));
    return answer;
  };
  const view = await classify(open);
  return {
    reader: {
      ...(view.anchor && view.follows ? { anchor: view.anchor, follows: classified(earlier => view.follows!(earlier)) } : {}),
      budgetLeft: classified((...args) => view.budgetLeft(...args)),
      budgetUsed: classified((...args) => view.budgetUsed(...args)),
      nonceWord: classified((...args) => view.nonceWord(...args)),
      verifyCanonical: async () => {
        try {
          await view.verifyCanonical();
        } catch (error) {
          if (isChainRpcTransportError(error) || error instanceof SettlementChanged) throw error;
          throw new SettlementChanged('Could not confirm settlement block');
        }
      },
    },
    settled: async () => {
      // Also for those that the end of another one led to.
      for (const read of started) await read;
      if (changed) throw changed;
    },
  };
}

/** Each attempt owns its reader and validates the anchor after the final read.
 * Only the reader's failures select another read: a reference it cannot read at,
 * an anchor that changed, or a transport failure. An observer's own error ends the
 * read. Only unavailable snapshot support can downgrade to a live observation.
 * Nothing read at a block of those `replaced` counts, or at one after it. Each that
 * is found replaced is added, for a caller that reads again. */
export async function readAtSettlement<T>(chain: SettlementSource,
  observe: (read: SettlementRead) => Promise<T>, replaced: SettlementBlock[] = []): Promise<T> {
  let failure: unknown;
  if (chain.settlementSnapshot) {
    for (const reference of ['hash', 'number'] as const) {
      try {
        const { reader, settled } = await openView(() => chain.settlementSnapshot!(reference, replaced));
        const result = await observe({ reader, evidence: reference === 'hash' ? 'anchored' : 'rechecked' }).finally(settled);
        await reader.verifyCanonical();
        return result;
      } catch (error) {
        if (error instanceof SettlementUnreadable) continue;
        if (!(error instanceof SettlementChanged) && !isChainRpcTransportError(error)) throw error;
        if (error instanceof SettlementChanged && error.replaced) replaced.push(error.replaced);
        failure = error;
      }
    }
  }
  // A live read does not say which block it is of: it may be one that was replaced.
  if (failure || replaced.length > 0) throw failure ?? new SettlementChanged('Settlement block changed');
  return observe({ reader: await chain.settlementBalances?.() ?? chain, evidence: 'live' });
}
