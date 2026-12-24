// SPDX-License-Identifier: Apache-2.0
import { Contract, toQuantity, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';
import { RpcEndpointsExhaustedError, isChainRpcTransportError } from './chain-rpc-transport-error.js';
import { isHistoricalStateUnavailable } from './evm-adapter-base.js';
import { isRetryableRpcError } from './evm-adapter-rpc.js';
import { collectEvmErrorText } from './evm-error-text.js';
import {
  SettlementChanged, SettlementForked, SettlementUnreadable,
  type SettlementRead, type SettlementReference, type SettlementSource, type SettlementView,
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
// Geth: "header not found", "header for hash not found". Erigon: "block <hash> not found". Nethermind: "<hash> could not be
// found". Reth and Besu: "block not found".
const NO_SUCH_BLOCK = /\b(?:header|block)(?: \S+){0,3} not found\b|\bcould not be found\b|\bunknown block\b/u;
// The contract's own answer. ethers gives a revert's code to whatever an endpoint refuses a call with, and these words to none else.
const REVERTED = /\bexecution reverted\b/u;

/** Why an endpoint that may have the block gave no answer there: it takes no such reference, cannot read there, or says neither. */
interface Refusal { why: 'untaken' | 'unread' | 'unknown'; error: unknown }

export async function settlementReader(hubAddress: string, read: Read, reference: SettlementReference = 'hash'): Promise<SettlementView> {
  const tip = await read('getBlock', p => p.getBlock('latest'), { isEmptyResult: block => !block });
  if (!tip?.hash) throw new SettlementUnreadable('Settlement block unavailable');
  const hash = tip.hash;
  const height = toQuantity(tip.number);
  const changed = () => new SettlementChanged('Settlement block changed');
  const forked = () => new SettlementForked('Settlement block changed: an endpoint has another at that height');
  const canonical = async (provider: JsonRpcProvider) => {
    const header = await provider.send('eth_getBlockByNumber', [height, false]);
    if (!header?.hash) return false;
    // A missing header may fail over. A conflicting header invalidates the
    // anchor even if another provider still serves the previous fork.
    if (header.hash !== hash) throw forked();
    return true;
  };
  /**
   * What an endpoint answers a call at the block, or why it does not. `null`: it does not have the block. Another may. A
   * refusal says little by itself: by hash, clients refuse a call at a block they replaced, and at one they have yet to take
   * up, each in its own words. The header that the endpoint has at that height tells which it is. `again`: it was asked by
   * hash before, and has a block at that height.
   */
  const callAt = async (provider: JsonRpcProvider, tx: Parameters<Send>[1], again = false): Promise<string | null | Refusal> => {
    const call = (at: unknown): Promise<string> => provider.send('eth_call', [tx, at]);
    const block = reference === 'number' ? height : { blockHash: hash, requireCanonical: true };
    try {
      return await call(block);
    } catch (error) {
      const words = collectEvmErrorText(error);
      const refuted = NOT_CANONICAL.test(words);
      if (!refuted) {
        if (unsupportedReference(error)) return { why: 'untaken', error };
        // No answer, which says nothing of the block.
        if (isRetryableRpcError(error)) throw error;
      }
      const has = await canonical(provider).catch((failed) => {
        if (failed instanceof SettlementChanged) throw failed;
        return 'unknown' as const;
      });
      if (!has) return null;
      // The words stand where no header came.
      if (refuted && has === 'unknown') throw forked();
      if (REVERTED.test(words)) throw error;
      // By hash, one that keeps no state for it may still have it by number.
      const unread = refuted || NO_SUCH_BLOCK.test(words) || (reference === 'number' && isHistoricalStateUnavailable(error));
      if (reference === 'number' || !unread) return { why: unread ? 'unread' : 'unknown', error };
      if (again) throw changed();
      // The node that was called is only behind if it has no block at that height. If it has one, it took this one up by now, or
      // has another there, though the header came from a node that has this one.
      const hasOne = await call(height).then(() => true, (refused: unknown) => {
        if (isRetryableRpcError(refused)) throw refused;
        return REVERTED.test(collectEvmErrorText(refused));
      });
      return hasOne ? callAt(provider, tx, true) : { why: 'unread', error };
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
  /** Whether a call was answered at this reference: endpoints take it then, whatever they say to the next one. */
  let answered = false;
  const { storage, budgetLeft, budgetUsed, nonceWord } = await resolveLedger(hubAddress, async (label, tx) => {
    const refusals: Refusal[] = [];
    const refused = (why: Refusal['why']) => refusals.find(refusal => refusal.why === why);
    let failed = false;
    const result = await read<string | null | Refusal>(label, async provider => {
      const answer = reference === 'number' ? await onThisChain(provider, () => callAt(provider, tx)) : await callAt(provider, tx);
      if (answer !== null && typeof answer !== 'string') refusals.push(answer);
      return answer;
    }, { isEmptyResult: answer => typeof answer !== 'string' }).catch((error: unknown) => {
      // While one endpoint is down, another that may take no hash can be read by number.
      if (reference === 'number' || !isChainRpcTransportError(error) || !(refused('untaken') ?? refused('unknown'))) throw error;
      failed = true;
      return null;
    });
    if (typeof result === 'string') {
      answered = true;
      return result;
    }
    const message = 'No endpoint could read at the settlement block';
    const [untaken, unknown] = [refused('untaken'), refused('unknown')];
    if (reference === 'number') {
      if (unknown) throw unknown.error;
      // A block that no endpoint has any more was replaced.
      if (!untaken && !refused('unread')) throw changed();
      throw new SettlementUnreadable(message);
    }
    const refusal = untaken ?? unknown;
    // Each lacks the block, or any at its height.
    if (!refusal) throw new SettlementUnreadable(message, true);
    // They took a hash before: the endpoint failed.
    if (answered) throw new RpcEndpointsExhaustedError(message, { cause: refusal.error });
    throw new SettlementUnreadable(message, untaken && !failed ? false : undefined, { cause: refusal.error });
  });
  return {
    ancestry: {
      anchor: { number: tip.number, hash, storage },
      follows: async earlier => earlier.storage === storage && earlier.number <= tip.number && await hashAt(earlier.number) === earlier.hash,
    },
    budgetLeft,
    budgetUsed,
    nonceWord,
    async verifyCanonical() {
      const confirmed = await read('queryInferenceSettlement.verifyCanonical',
        async provider => await canonical(provider) ? true : null, skipMissing);
      if (!confirmed) throw changed();
    },
  };
}

/**
 * A view, and the end of all that was asked of it. `settled` ends once every read started has, and throws when one of them
 * found that the anchor changed. That goes for all of them, whichever failed first, and whatever their observer made of it.
 */
async function openView(open: () => Promise<SettlementView>): Promise<{ reader: SettlementView; settled(): Promise<void> }> {
  const started: Array<Promise<void>> = [];
  let changed: SettlementChanged | undefined;
  const noted = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    const answer = read(...args);
    started.push(answer.then(() => {}, (error: unknown) => {
      // A fork that one found is not hidden by what another did.
      if (error instanceof SettlementChanged && !(changed instanceof SettlementForked)) changed = error;
    }));
    return answer;
  };
  const view = await open();
  const { ancestry } = view;
  return {
    reader: {
      ...(ancestry && { ancestry: { anchor: ancestry.anchor, follows: noted(earlier => ancestry.follows(earlier)) } }),
      budgetLeft: noted((...args) => view.budgetLeft(...args)),
      budgetUsed: noted((...args) => view.budgetUsed(...args)),
      nonceWord: noted((...args) => view.nonceWord(...args)),
      verifyCanonical: () => view.verifyCanonical(),
    },
    settled: async () => {
      // Also for those that the end of another one led to.
      for (const read of started) await read;
      if (changed) throw changed;
    },
  };
}

/**
 * Each attempt owns its reader, and validates the anchor after the final read. An observer's own error ends the read, and so
 * does what a contract answered. So does a fork: another read could be at the block that goes, and an endpoint that still has
 * it would confirm that.
 *
 * Only by a block's hash is an answer sure to be of that block. Any other failure has a read by hash made once more so, at the
 * newest block then. One by number follows only where endpoints may take no hash. A live one is made only where all are behind
 * the newest block, or none can read by number either, and nothing failed or changed before.
 */
export async function readAtSettlement<T>(chain: SettlementSource,
  observe: (read: SettlementRead) => Promise<T>): Promise<T> {
  const looks: SettlementReference[] = chain.settlementSnapshot ? ['hash', 'hash', 'number'] : [];
  let failure: unknown;
  for (let look = 0; look < looks.length; look++) {
    const reference = looks[look]!;
    try {
      const { reader, settled } = await openView(() => chain.settlementSnapshot!(reference));
      const result = await observe({ reader, evidence: reference === 'hash' ? 'anchored' : 'rechecked' }).finally(settled);
      await reader.verifyCanonical();
      return result;
    } catch (error) {
      if (error instanceof SettlementUnreadable) {
        // Not asked again by what an endpoint says it does not take, nor by number where all are behind.
        if (error.taken === false) look = looks.lastIndexOf(reference);
        else if (error.taken && look > 0) break;
        continue;
      }
      const readsAgain = error instanceof SettlementChanged ? !(error instanceof SettlementForked) : isChainRpcTransportError(error);
      if (!readsAgain) throw error;
      failure = error;
      if (look > 0) break;
    }
  }
  if (failure) throw failure;
  return observe({ reader: await chain.settlementBalances?.() ?? chain, evidence: 'live' });
}
