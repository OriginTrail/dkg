// SPDX-License-Identifier: Apache-2.0
import { Contract, isCallException, isError, toQuantity, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';
import { RpcEndpointsExhaustedError, isChainRpcTransportError } from './chain-rpc-transport-error.js';
import { isRetryableRpcError } from './evm-adapter-rpc.js';
import { collectEvmErrorText } from './evm-error-text.js';
import {
  SettlementChanged, SettlementForked, SettlementUnreadable,
  type SettlementLook, type SettlementRead, type SettlementSource, type SettlementView, type UnreadableReason,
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
  const settlement = new Contract(await call(hub, 'getContractAddress', ['QueryInferenceSettlement']), loadAbi('QueryInferenceSettlement'));
  const bound = await call(settlement, 'queryInferenceStorage', []);
  const storage = new Contract(bound, loadAbi('QueryInferenceStorage'));
  return {
    storage: String(bound),
    budgetLeft: async (id: string, index: number) => BigInt(await call(settlement, 'budgetLeft', [id, index])),
    budgetUsed: async (id: string, index: number) => BigInt(await call(storage, 'budgetUsed', [id, index])),
    nonceWord: async (id: string, seller: bigint, word: bigint) =>
      BigInt(await call(storage, 'nonceWord', [id, seller, word])),
  };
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

/**
 * How many blocks before the newest one the looks after the first are. An endpoint that lags, or one of several nodes behind
 * its address, has that block, and a fork seldom goes back as far. It is 3 s old where a block comes every 0.2 s. Clients that
 * keep only recent state keep that of more blocks than this.
 */
const BLOCKS_BACK = 16;

/** Why an endpoint that may have the block gave no answer there, and what it said. */
interface Refusal { why: UnreadableReason; error: unknown }

export async function settlementReader(hubAddress: string, read: Read, look: SettlementLook = 'newest'): Promise<SettlementView> {
  const byNumber = look === 'numbered';
  const block = await read('getBlock', async provider => {
    const newest = await provider.getBlock('latest');
    return newest && look !== 'newest' ? provider.getBlock(Math.max(0, newest.number - BLOCKS_BACK)) : newest;
  }, { isEmptyResult: found => !found });
  if (!block?.hash) throw new SettlementUnreadable('Settlement block unavailable', 'unknown');
  const hash = block.hash;
  const height = toQuantity(block.number);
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
    try {
      return await call(byNumber ? height : { blockHash: hash, requireCanonical: true });
    } catch (error) {
      const words = collectEvmErrorText(error);
      const refuted = NOT_CANONICAL.test(words);
      if (!refuted) {
        if (unsupportedReference(error)) return { why: 'unsupported', error };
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
      // One that says it keeps no state for the block is not behind: by the block's number, it may still have it.
      const behind = refuted || NO_SUCH_BLOCK.test(words);
      if (byNumber || !behind) return { why: behind ? 'behind' : 'unknown', error };
      if (again) throw changed();
      // The node that was called is only behind if it has no block at that height. If it has one, it took this one up by now, or
      // has another there, though the header came from a node that has this one.
      const hasOne = await call(height).then(() => true, (refused: unknown) => {
        if (isRetryableRpcError(refused)) throw refused;
        return REVERTED.test(collectEvmErrorText(refused));
      });
      return hasOne ? callAt(provider, tx, true) : { why: 'behind', error };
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
    if (number === block.number) return hash;
    const header = await read<{ hash?: string } | null>('queryInferenceSettlement.verifyCanonical', provider =>
      onThisChain(provider, () => provider.send('eth_getBlockByNumber', [toQuantity(number), false])), skipMissing);
    return header?.hash;
  };
  /** Whether a call was answered at this block: endpoints take such a reference then, whatever they say to the next one. */
  let answered = false;
  const { storage, budgetLeft, budgetUsed, nonceWord } = await resolveLedger(hubAddress, async (label, tx) => {
    const refusals: Refusal[] = [];
    const refused = (why: Refusal['why']) => refusals.find(refusal => refusal.why === why);
    let failed = false;
    const result = await read<string | null | Refusal>(label, async provider => {
      const answer = byNumber ? await onThisChain(provider, () => callAt(provider, tx)) : await callAt(provider, tx);
      if (answer !== null && typeof answer !== 'string') refusals.push(answer);
      return answer;
    }, { isEmptyResult: answer => typeof answer !== 'string' }).catch((error: unknown) => {
      // While one endpoint is down, another that may take no hash can be read by number.
      if (!isChainRpcTransportError(error) || !(refused('unsupported') ?? refused('unknown'))) throw error;
      failed = true;
      return null;
    });
    if (typeof result === 'string') {
      answered = true;
      return result;
    }
    // By number, a block that no endpoint has any more was replaced.
    if (byNumber && !refusals.length) throw changed();
    const message = 'No endpoint could read at the settlement block';
    const refusal = refused('unsupported') ?? refused('unknown');
    // Each lacks the block, or any at its height.
    if (!refusal) throw new SettlementUnreadable(message, 'behind');
    // They took such a reference before: the endpoint failed.
    if (answered) throw new RpcEndpointsExhaustedError(message, { cause: refusal.error });
    throw new SettlementUnreadable(message, failed ? 'unknown' : refusal.why, { cause: refusal.error });
  });
  return {
    ancestry: {
      anchor: { number: block.number, hash, storage },
      follows: async earlier => earlier.storage === storage && earlier.number <= block.number && await hashAt(earlier.number) === earlier.hash,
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
 * An observer gets the same promise that is handled here, so it may await a read late, or not at all, though that one failed.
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
 * Which look comes after one that failed, by why it did. None: `readAtSettlement` ends. `failed`: an endpoint did, or the
 * block changed, which says nothing of what endpoints take.
 */
const NEXT_LOOK: Readonly<Record<SettlementLook, Partial<Record<UnreadableReason | 'failed', SettlementLook>>>> = {
  newest: { behind: 'older', unknown: 'older', failed: 'older', unsupported: 'numbered' },
  older: { unknown: 'numbered', unsupported: 'numbered' },
  numbered: {},
};

/** Why a look failed, or nothing where that is its answer, which no other look may change. */
function failureOf(error: unknown, look: SettlementLook): UnreadableReason | 'failed' | undefined {
  if (error instanceof SettlementUnreadable) return error.reason;
  // Another look could be at the block that goes, and an endpoint that still has it would confirm that.
  if (error instanceof SettlementForked) return undefined;
  if (error instanceof SettlementChanged || isChainRpcTransportError(error)) return 'failed';
  // What a contract answers counts at the newest block. At an older one, what it is asked for may not have been there yet.
  return look !== 'newest' && (isCallException(error) || isError(error, 'BAD_DATA')) ? 'behind' : undefined;
}

/**
 * Read the settlement at one block. Each look owns its reader, and has its block confirmed after the final read. An
 * observer's own error ends the read, and so do what a contract answered at the newest block, and a fork.
 *
 * Only by a block's hash is an answer sure to be of that block. A look that failed is followed by one at a block some way
 * back, which nodes that lag have too. It lacks what came since. By number, all that endpoints without hashes take, that
 * also has the nodes behind one address read the same block, unless their chains part further back.
 *
 * No balance is read at whatever block an endpoint is at: nothing tells then which calls it has. Where no look can be made,
 * the read fails as one that no endpoint answered.
 */
export async function readAtSettlement<T>(chain: SettlementSource,
  observe: (read: SettlementRead) => Promise<T>): Promise<T> {
  let failure: unknown;
  let unread: unknown;
  let look: SettlementLook | undefined = 'newest';
  while (look) {
    const at: SettlementLook = look;
    try {
      const { reader, settled } = await openView(() => chain.settlementSnapshot(at));
      const result = await observe({ reader, evidence: at === 'numbered' ? 'rechecked' : 'anchored' }).finally(settled);
      await reader.verifyCanonical();
      return result;
    } catch (error) {
      const why = failureOf(error, at);
      if (!why) throw error;
      // That endpoints cannot be read at a later look's block does not hide that they failed before.
      if (why === 'failed') failure = error;
      else unread = error;
      look = NEXT_LOOK[at][why];
    }
  }
  throw failure ?? new RpcEndpointsExhaustedError('No endpoint could read the settlement at a block', { cause: unread });
}
