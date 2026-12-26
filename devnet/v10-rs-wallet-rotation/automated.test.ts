/**
 * V10 Random Sampling — operational-wallet rotation, end-to-end on a live devnet.
 *
 * A core signs its Random Sampling writes (`createChallenge`, `submitProof`)
 * with its registered operational wallets in turn. The selection itself is
 * unit-tested in `packages/chain/test/evm-adapter.unit.test.ts`; here the
 * deployed contracts, the real prover loop and a node with three wallets show it.
 *
 * What the node promises (`selectSigner` and `nextRandomSamplingSigner` in
 * `packages/chain/src/evm-adapter-base.ts`): round robin. Each write goes to the
 * wallet that follows, in the node's own order, the one used last. A wallet is
 * passed over when it isn't registered for the node, has no gas, or still has
 * another write under way. All writes of the node share one cursor, so the turn
 * is exact between two Random Sampling writes with no other write in between.
 * Before a wallet other than the first one signs, the node asks the chain
 * whether it still belongs to its identity, and drops it if it doesn't.
 *
 * The suite makes its own work: another core publishes a public asset, and the
 * chain is mined to the next proof period as soon as the observed core has
 * proved the present one. Then:
 *   1. every Random Sampling transaction of the core comes from one of its
 *      registered operational wallets, each comes from the next in turn, and
 *      every wallet has its turn;
 *   2. a wallet that is taken off the identity on chain, without telling the
 *      node, signs nothing more, and the others go on in turn;
 *   3. put back through the node, it takes its turns again. (`afterAll` puts it
 *      back too, should a test fail in between.)
 *
 * Blocks are mined one by one, at least a second of chain time each: the chain's
 * clock runs a few minutes ahead afterwards, far less than an epoch.
 *
 * Run:
 *   ./scripts/devnet.sh clean
 *   ./scripts/devnet.sh start 6
 *   pnpm test:devnet:v10-rs-wallet-rotation
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ethers } from 'ethers';
import {
  CONTEXT_GRAPH,
  contractAt,
  detectDevnet,
  ensureAllIdentities,
  getJson,
  makeNquadsFile,
  nextNonce,
  postJson,
  publishViaCli,
  sleep,
  type DevnetNode,
  type DevnetState,
} from '../_bootstrap/harness.js';
import { neighbours, withoutTurns, type FailedTick, type Turn } from './turns.js';

const OBSERVED_NODE = 1;
// Not the observed node: its own publishes would move its wallet cursor.
const PUBLISHING_NODE = 2;
const PROOF_WAIT_MS = 60_000;
const TURNS_WAIT_MS = 270_000;

const RS_IFACE = new ethers.Interface([
  'function createChallenge()',
  'function submitProof(bytes content, bytes32[] proof)',
  'function getActiveProofingPeriodDurationInBlocks() view returns (uint16)',
]);

let state: DevnetState;
let node: DevnetNode;
let identityStorage: ethers.Contract;
let randomSampling: ethers.Contract;
let randomSamplingAddress: string;
/** The node's operational wallets in its own order, the first one the primary. Lowercase, as all addresses here. */
let wallets: string[];
/** Every address the node holds a key for, so the admin wallet too: a write it signs must be seen, and fail. */
let nodeKeys: Set<string>;
let takenOff: string | undefined;

/** Ticks that may have spent a wallet's turn without a transaction, at the block they were seen. */
const failedTicks: Array<FailedTick & { at: string; kind: string }> = [];
let lastTick = 'none seen';

const headBlock = async (): Promise<number> => Number(await state.provider.send('eth_blockNumber', []));

const identityOf = async (wallet: string, block?: number): Promise<bigint> =>
  BigInt(await identityStorage.getIdentityId(ethers.getAddress(wallet), block === undefined ? {} : { blockTag: block }));

/**
 * Single `evm_mine` calls (the provider sends them in batches), not `hardhat_mine`: inside
 * such a range the chain answers historical reads as if there were no contracts (see
 * `devnet_mine_blocks` in scripts/devnet-publish-helpers.sh).
 */
const mineBlocks = (count: number): Promise<unknown> =>
  Promise.all(Array.from({ length: count }, () => state.provider.send('evm_mine', [])));

/** The proof period that the head is in; the contract's own cursor moves only with a transaction. */
async function currentPeriod(): Promise<{ head: number; start: number; next: number }> {
  const duration = Number(await randomSampling.getActiveProofingPeriodDurationInBlocks());
  const stored = Number(await state.rss.getActiveProofPeriodStartBlock());
  const head = await headBlock();
  const start = stored + Math.floor((head - stored) / duration) * duration;
  return { head, start, next: start + duration };
}

async function noteLastTick(): Promise<void> {
  const { status, json } = await getJson(node, '/api/random-sampling/status');
  expect(status, `random-sampling status of node${node.num}: ${JSON.stringify(json)}`).toBe(200);
  expect(json.enabled, `node${node.num} runs no Random Sampling prover`).toBe(true);
  const { inflight, lastTickAt: at, lastOutcome } = json.loop ?? {};
  // While a tick runs, `lastTickAt` is already its own and `lastOutcome` still that of the one before.
  if (inflight || !lastOutcome) return;
  const kind = String(lastOutcome.kind);
  lastTick = `${kind} at ${at}`;
  const sendsOrWaits = ['submitted', 'already-solved', 'kc-not-synced', 'cg-not-found'].includes(kind);
  if (!sendsOrWaits && failedTicks.at(-1)?.at !== at) failedTicks.push({ block: await headBlock(), at, kind });
}

/** Whether the node solves a challenge of the period that starts at `periodStart`, or a later one, in time. */
async function provesPeriod(periodStart: number, timeoutMs: number): Promise<boolean> {
  for (const deadline = Date.now() + timeoutMs; ;) {
    await noteLastTick();
    const challenge = await state.rss.getNodeChallenge(node.identityId);
    if (Number(challenge[4]) >= periodStart && challenge[6] === true) return true;
    if (Date.now() >= deadline) return false;
    await sleep(1_000);
  }
}

/** The node's transactions after block `after`, in the order of the chain. */
async function turnsAfter(after: number): Promise<Turn[]> {
  const head = await headBlock();
  const blocks = await Promise.all(
    Array.from({ length: head - after }, (_, i) => state.provider.getBlock(after + 1 + i, true)),
  );
  return Promise.all(blocks.flatMap((block, i) => {
    if (!block) throw new Error(`the chain has no block ${after + 1 + i}, its head is ${head}`);
    return block.prefetchedTransactions.filter((tx) => nodeKeys.has(tx.from.toLowerCase()));
  }).map(async (tx) => {
    const method = tx.to?.toLowerCase() === randomSamplingAddress ? RS_IFACE.parseTransaction(tx)?.name : undefined;
    return {
      block: tx.blockNumber!,
      from: tx.from.toLowerCase(),
      call: method === 'createChallenge' || method === 'submitProof' ? method : 'other',
      succeeded: (await state.provider.getTransactionReceipt(tx.hash))?.status === 1,
    } satisfies Turn;
  }));
}

const describeTurns = (turns: Turn[]): string => turns
  .map(({ block, call, from, succeeded }) => `block ${block} ${call}${succeeded ? '' : ' (reverted)'} from ${from}`)
  .join('\n  ') || 'none';

/** What a node has to land: proofs, pairs of neighbours, and `each` successful writes from every one of `signers`. */
interface Wanted { proofs: number; pairs: number; signers: string[]; each: number }

/** Mine from period to period until the node has landed all of that after block `after`. */
async function takeTurns(after: number, { proofs, pairs, signers, each }: Wanted): Promise<Turn[]> {
  for (const deadline = Date.now() + TURNS_WAIT_MS; ;) {
    await provesPeriod((await currentPeriod()).start, PROOF_WAIT_MS);
    const turns = await turnsAfter(after);
    const proved = turns.filter(({ call, succeeded }) => call === 'submitProof' && succeeded).length;
    const pairsSeen = neighbours(turns, failedTicks).length;
    const missing = withoutTurns(turns, signers, each);
    if (proved >= proofs && pairsSeen >= pairs && missing.length === 0) return turns;
    if (Date.now() >= deadline) {
      throw new Error(
        `node${node.num} landed ${proved} of ${proofs} proofs and ${pairsSeen} of ${pairs} pairs of ` +
        `neighbouring writes within ${TURNS_WAIT_MS / 1000} s after block ${after}; ` +
        `wallets that signed fewer than ${each}: ${missing.join(', ') || 'none'}; last tick: ${lastTick}; ` +
        `its transactions:\n  ${describeTurns(turns)}`,
      );
    }
    const { head, next } = await currentPeriod();
    await mineBlocks(next - head + 1);
  }
}

/** Every Random Sampling write comes from a registered operational wallet, and from the one whose turn it is in `order`. */
async function expectTurns(after: number, turns: Turn[], order: string[]): Promise<void> {
  const seen = `the node's transactions after block ${after}:\n  ${describeTurns(turns)}`;
  console.log(`[rs-rotation] ${seen}`);
  for (const { from, block, call } of turns.filter((turn) => turn.call !== 'other')) {
    expect(wallets, `${call} in block ${block} is not signed by an operational wallet of node${node.num}`).toContain(from);
    expect(await identityOf(from, block), `${call} in block ${block}: identity of ${from} at that block`).toBe(node.identityId);
  }
  const outOfTurn = neighbours(turns, failedTicks).flatMap(([first, second]) => {
    const expected = order[(order.indexOf(first.from) + 1) % order.length]!;
    return order.includes(first.from) && second.from === expected
      ? [] : [`block ${second.block}: ${second.from} after ${first.from}, expected ${expected}`];
  });
  expect(outOfTurn, `the order is ${order.join(', ')}; ${seen}`).toEqual([]);
  // A single failed tick happens on a busy machine (a transport error). More than one means that a turn keeps failing.
  expect(failedTicks.filter(({ block }) => block > after).length, `failed ticks: ${JSON.stringify(failedTicks)}; ${seen}`)
    .toBeLessThanOrEqual(1);
}

async function putBack(wallet: string): Promise<number> {
  const { status, json } = await postJson(node, '/api/operational-wallets', { address: ethers.getAddress(wallet) });
  expect(status, `node${node.num} did not put ${wallet} back: ${JSON.stringify(json)}`).toBe(200);
  expect(await identityOf(wallet), `identity of ${wallet} after it was put back`).toBe(node.identityId);
  return Number(json.blockNumber);
}

beforeAll(async () => {
  const detected = await detectDevnet(6);
  if (!detected) {
    throw new Error('No devnet detected — run `./scripts/devnet.sh start 6` before this suite.');
  }
  state = detected;
  await ensureAllIdentities(state, 4);
  node = state.nodes[OBSERVED_NODE]!;
  identityStorage = contractAt(state, 'IdentityStorage', ['function getIdentityId(address operational) view returns (uint72)']);
  const address: string = await state.hub.getContractAddress('RandomSampling');
  randomSamplingAddress = address.toLowerCase();
  randomSampling = new ethers.Contract(address, RS_IFACE, state.provider);

  // Only wallets the node holds the key of can take turns, and it passes over one without gas.
  const { status, json } = await getJson(node, '/api/operational-wallets');
  expect(status, `operational wallets of node${node.num}: ${JSON.stringify(json)}`).toBe(200);
  const listed = json.wallets as Array<{ address: string; isAdmin: boolean; isPrimary: boolean }>;
  nodeKeys = new Set(listed.map((wallet) => wallet.address.toLowerCase()));
  const operational = listed.filter((wallet) => !wallet.isAdmin);
  expect(operational[0]?.isPrimary, 'the first wallet of the list is the primary one').toBe(true);
  wallets = operational.map((wallet) => wallet.address.toLowerCase());
  expect(wallets.length, 'the devnet gives each node three operational wallets (NUM_OP_WALLETS in scripts/devnet.sh)')
    .toBeGreaterThanOrEqual(3);
  for (const wallet of wallets) {
    expect(await identityOf(wallet), `identity of operational wallet ${wallet}`).toBe(node.identityId);
    expect(await state.provider.getBalance(wallet), `gas of operational wallet ${wallet}`).toBeGreaterThan(0n);
  }

  // Something to prove: on a fresh network nothing is published yet, and no core can draw a challenge.
  const before = await headBlock();
  const { path } = makeNquadsFile(import.meta.dirname, 'rs-rotation', CONTEXT_GRAPH,
    Array.from({ length: 20 }, (_, i) => ({ predicate: `https://schema.org/value${i}`, object: `"rotation ${i}"` })));
  const published = await publishViaCli(state.nodes[PUBLISHING_NODE]!, CONTEXT_GRAPH, path);
  expect(published.status, published.raw).toBe('confirmed');
  await takeTurns(before, { proofs: 1, pairs: 0, signers: [], each: 0 });
});

afterAll(async () => {
  if (takenOff && await identityOf(takenOff) !== node.identityId) await putBack(takenOff);
});

describe('V10 Random Sampling — operational-wallet rotation', () => {
  it('signs each write with the next of its registered operational wallets', async () => {
    const after = await headBlock();
    // Two rounds, over at least three proof periods.
    const turns = await takeTurns(after, { proofs: 3, pairs: 2 * wallets.length, signers: wallets, each: 2 });
    await expectTurns(after, turns, wallets);
  });

  it('stops using a wallet that was taken off its identity on chain, and the others go on in turn', async () => {
    // The second one: the first anchors the identity, and passing over the second has to lead
    // to the third. A node that only falls back to the first after a refusal fails the order.
    const wallet = wallets[1]!;
    const admin = new ethers.Wallet(node.admin.privateKey, state.provider);
    const identity = new ethers.Contract(
      await state.hub.getContractAddress('Identity'), ['function removeKey(uint72 identityId, bytes32 key)'], admin,
    );
    takenOff = wallet;
    const removal = await identity.removeKey(node.identityId, ethers.keccak256(wallet), {
      nonce: await nextNonce(state.provider, admin.address),
    });
    const after: number = (await removal.wait()).blockNumber;
    expect(await identityOf(wallet), `identity of ${wallet} after its removal`).toBe(0n);

    const others = wallets.filter((other) => other !== wallet);
    const turns = await takeTurns(after, { proofs: 2, pairs: 2 * others.length, signers: others, each: 2 });
    expect(turns.filter(({ from }) => from === wallet), `transactions of ${wallet} after its removal`).toEqual([]);
    await expectTurns(after, turns, others);
  });

  it('gives the wallet its turns again once it is put back', async () => {
    expect(takenOff, 'the test before this one takes a wallet off').toBeDefined();
    const after = await putBack(takenOff!);
    // One round is enough: the wallet that was put back is one of those that have to sign.
    const turns = await takeTurns(after, { proofs: 2, pairs: wallets.length, signers: wallets, each: 1 });
    await expectTurns(after, turns, wallets);
  });
});
