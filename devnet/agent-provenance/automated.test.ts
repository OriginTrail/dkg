/**
 * Automated 5-node devnet validation for the agent-provenance work.
 *
 * Walks through the runbook in `README.md` end-to-end against a real
 * 5-daemon devnet (4 core + 1 edge + Hardhat chain on port 8545). Each
 * `it()` block maps 1:1 to a mode in §4 of RFC-001. Companion to the
 * single-node Hardhat e2e suite at
 * `packages/publisher/test/agent-provenance-e2e.test.ts`, which covers
 * the contract+publisher correctness; this file covers the multi-node
 * ACK quorum + CLI plumbing on top.
 *
 * For every publish it reads back from the chain who is the author, who sent the
 * transaction, which node it names, and who paid how much: the sender's own wallet
 * the full price, or a publishing conviction account (PCA) the discounted one.
 *
 * The order matters: the modes that pay from the edge's own wallets come first, while
 * those wallets are on no PCA. Mode (a) then registers them. A second run on the same
 * devnet takes them off again in beforeAll.
 *
 * **How to run**:
 *
 *   ./scripts/devnet.sh clean
 *   ./scripts/devnet.sh start 5
 *   pnpm test:devnet:agent-provenance
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import {
  CONTEXT_GRAPH,
  REPO_ROOT,
  contractAt,
  createFreshPca,
  detectDevnet,
  ensureAllIdentities,
  fundTrac,
  makeNquadsFile,
  nextNonce,
  publishViaCli,
  setEth,
  type DevnetNode,
  type DevnetState,
  type FreshPca,
} from '../_bootstrap/harness.js';

const CORES = [1, 2, 3, 4];
const LIFECYCLE = new ethers.Interface(
  JSON.parse(readFileSync(join(REPO_ROOT, 'packages/evm-module/abi/KnowledgeAssetsLifecycle.json'), 'utf8')),
);

let s: DevnetState;
let core1: DevnetNode;
let edge: DevnetNode;
/** A PCA whose primary node is core1. The edge's wallets join it in mode (a). */
let corePca: FreshPca;
let assets: ethers.Contract;
let pca: ethers.Contract;

const lower = (addresses: string[]) => addresses.map((address) => address.toLowerCase());
const walletsOf = (node: DevnetNode) => lower(node.opWallets.map((wallet) => wallet.address));

/** Sum TRAC balance across all op wallets — robust against daemon's wallet rotation. */
async function sumOpBalances(node: DevnetNode): Promise<bigint> {
  let total = 0n;
  for (const w of node.opWallets) total += (await s.token.balanceOf(w.address)) as bigint;
  return total;
}

/** The PCAs the node's op wallets are registered on (0 = none). */
async function accountsOf(node: DevnetNode): Promise<bigint[]> {
  return Promise.all(node.opWallets.map((w) => s.nft.agentToAccountId(w.address) as Promise<bigint>));
}

/** Takes the edge's op wallets off the PCAs an earlier run left them on, and refills them. */
async function resetEdgeWallets(): Promise<void> {
  for (const { address } of edge.opWallets) {
    const accountId: bigint = await s.nft.agentToAccountId(address);
    if (accountId > 0n) {
      const owner: string = await s.nft.ownerOf(accountId);
      await setEth(s, owner);
      await s.provider.send('hardhat_impersonateAccount', [owner]);
      const signer = await s.provider.getSigner(owner);
      await (await (pca.connect(signer) as ethers.Contract).deregisterAgent(accountId, address)).wait();
    }
    if ((await s.token.balanceOf(address)) < ethers.parseEther('1000')) {
      await fundTrac(s, address, ethers.parseEther('1000000'));
    }
  }
}

/** Committed publishing allocation of every core. RFC-51: only a PCA's commitment moves it, never a publish. */
async function coreAllocations(epoch: bigint): Promise<string[]> {
  const eps = contractAt(s, 'EpochStorageV8', [
    'function getNodeEpochPublishingAllocation(uint72, uint256) view returns (uint96)',
  ]);
  return Promise.all(CORES.map(async (num) =>
    `core${num}=${await eps.getNodeEpochPublishingAllocation(s.nodes[num]!.identityId, epoch)}`));
}

/**
 * Runs one publish from `node` and returns what the chain says about it. `price` is the
 * undiscounted cost, `paidByWallets` what the node's op wallets lost, and `paidByPca` what
 * core1's PCA spent. Spend is kept per billing window: the window of the start plus the
 * next one covers a publish that crosses a boundary.
 */
async function publishAndSettle(
  node: DevnetNode,
  publish: () => Promise<{ status: string; kaId?: bigint; txHash?: string }>,
) {
  const epoch: bigint = await contractAt(s, 'Chronos', ['function getCurrentEpoch() view returns (uint256)']).getCurrentEpoch();
  const window = BigInt(await s.nft.getCurrentBillingWindow(corePca.accountId));
  const spent = async (): Promise<bigint> =>
    (await s.nft.windowSpent(corePca.accountId, window)) + (await s.nft.windowSpent(corePca.accountId, window + 1n));
  const before = { balance: await sumOpBalances(node), spent: await spent(), allocations: await coreAllocations(epoch) };

  const { status, kaId, txHash } = await publish();
  expect(status.toLowerCase()).toBe('confirmed');
  expect(txHash, 'the publish reports its transaction').toMatch(/^0x[0-9a-fA-F]{64}$/);

  const tx = await s.provider.getTransaction(txHash!);
  const call = LIFECYCLE.parseTransaction({ data: tx!.data });
  expect(call?.name).toBe('publish');
  const price: bigint = await assets.getTokenAmount(kaId!);
  expect(price, 'the publish has a price').toBeGreaterThan(0n);
  expect(await coreAllocations(epoch)).toEqual(before.allocations);
  return {
    price,
    author: (await assets.getLatestMerkleRootAuthor(kaId!)).toLowerCase() as string,
    sender: tx!.from.toLowerCase(),
    namedNode: call!.args[0].publisherNodeIdentityId as bigint,
    paidByWallets: before.balance - (await sumOpBalances(node)),
    paidByPca: (await spent()) - before.spent,
  };
}

/** A publish from the edge that names `namedNode`; the edge signs and sends it with its own wallets. */
async function publishFromEdge(name: string, namedNode: bigint) {
  const { path } = makeNquadsFile(import.meta.dirname, name, CONTEXT_GRAPH);
  const settled = await publishAndSettle(edge, () =>
    publishViaCli(edge, CONTEXT_GRAPH, path, { publisherNodeIdentityId: namedNode }));
  expect(walletsOf(edge)).toContain(settled.author);
  expect(walletsOf(edge)).toContain(settled.sender);
  expect(settled.namedNode).toBe(namedNode);
  return settled;
}

/** The PCA paid the discounted price, and the edge's wallets nothing. */
async function expectPaidByPca(settled: Awaited<ReturnType<typeof publishFromEdge>>): Promise<void> {
  const discounted: bigint = await pca.getDiscountedCost(corePca.accountId, settled.price);
  expect(discounted).toBeLessThan(settled.price);
  expect({ wallets: settled.paidByWallets, pca: settled.paidByPca }).toEqual({ wallets: 0n, pca: discounted });
}

/** The sender's own wallets paid the full price, and the PCA nothing. */
function expectPaidByWallets(settled: Awaited<ReturnType<typeof publishAndSettle>>): void {
  expect({ wallets: settled.paidByWallets, pca: settled.paidByPca }).toEqual({ wallets: settled.price, pca: 0n });
}

describe('Agent provenance — automated 5-node devnet validation', () => {
  beforeAll(async () => {
    const detected = await detectDevnet(5);
    if (!detected) {
      throw new Error(
        'Devnet not running. Run `./scripts/devnet.sh clean && ./scripts/devnet.sh start 5` first.',
      );
    }
    s = detected;
    core1 = s.nodes[1]!;
    edge = s.nodes[5]!;
    // The edge publishes with its wallets and needs no identity.
    await ensureAllIdentities(s, CORES.length);
    assets = contractAt(s, 'DKGKnowledgeAssets', [
      'function getLatestMerkleRootAuthor(uint256) view returns (address)',
      'function getTokenAmount(uint256) view returns (uint96)',
    ]);
    pca = contractAt(s, 'DKGPublishingConvictionNFT', [
      'function deregisterAgent(uint256, address) external',
      'function getDiscountedCost(uint256, uint96) view returns (uint96)',
    ]);
    await resetEdgeWallets();
    corePca = await createFreshPca(s, { primaryNode: core1.identityId });
  }, 180_000);

  // =========================================================================
  // Mode (c) — Same-operator edge + core, no PCA, full TRAC, names core3.
  // =========================================================================
  it('mode (c) — an edge whose wallets are on no PCA names core3 and pays the full price itself', async () => {
    expect(await accountsOf(edge)).toEqual(edge.opWallets.map(() => 0n));
    expectPaidByWallets(await publishFromEdge('mode-c', s.nodes[3]!.identityId));
  }, 180_000);

  // =========================================================================
  // Unauthorized PCA fall-through (§9.7 #9): the edge names a core that has a
  // PCA, but its wallets are not registered on it. The publish still succeeds,
  // from the edge's own TRAC, and the PCA is not drawn down.
  // =========================================================================
  it('unauthorized PCA fall-through — naming core1 does not let the edge spend from core1\'s PCA', async () => {
    expect(await accountsOf(edge)).toEqual(edge.opWallets.map(() => 0n));
    expectPaidByWallets(await publishFromEdge('mode-fallthrough', core1.identityId));
  }, 180_000);

  // =========================================================================
  // Mode (d) — Unattributed edge: explicit 0 names no core and still publishes.
  // =========================================================================
  it('mode (d) — an edge that names no node (0) publishes on-chain and pays the full price itself', async () => {
    expect(await accountsOf(edge)).toEqual(edge.opWallets.map(() => 0n));
    expectPaidByWallets(await publishFromEdge('mode-d', 0n));
  }, 180_000);

  // =========================================================================
  // Mode (a) — Self-publishing edge on its home core's PCA: discounted price,
  // paid by the PCA.
  // =========================================================================
  it('mode (a) — edge op-wallets on core1\'s PCA: the PCA pays the discounted price, the wallets nothing', async () => {
    const nftAsOwner = s.nft.connect(corePca.admin) as ethers.Contract;
    for (const w of edge.opWallets) {
      const nonce = await nextNonce(s.provider, corePca.admin.address);
      await (await nftAsOwner.registerAgent(corePca.accountId, w.address, { nonce })).wait();
    }
    expect(await accountsOf(edge)).toEqual(edge.opWallets.map(() => corePca.accountId));
    await expectPaidByPca(await publishFromEdge('mode-a', core1.identityId));
  }, 180_000);

  // =========================================================================
  // Mode (a) — STRICT: the publishing wallets hold ZERO TRAC, only gas (ETH).
  // This is how operators provision an agent wallet, and "balance unchanged"
  // above does not show that it works. The wallets stay empty from here on.
  // =========================================================================
  it('mode (a) strict — gas-only edge op-wallets (zero TRAC) publish via PCA', async () => {
    expect(await accountsOf(edge)).toEqual(edge.opWallets.map(() => corePca.accountId));
    for (const w of edge.opWallets) await fundTrac(s, w.address, 0n);
    expect(await sumOpBalances(edge)).toBe(0n);
    await expectPaidByPca(await publishFromEdge('mode-a-strict', core1.identityId));
  }, 180_000);

  // =========================================================================
  // Mode (b) — Publisher-as-a-service: end-user agent attribution via
  // daemon-side AuthorAttestation signing (Phase 4).
  //
  // A custodial agent registers on core2's daemon and publishes there with its
  // own bearer token. The daemon resolves the token to the agent's key and signs
  // the EIP-712 AuthorAttestation with it, so the author on-chain is the agent,
  // while core2 sends the transaction, is named in it, and pays the full price.
  // =========================================================================
  it('mode (b) — a registered agent publishes through core2: the agent is the author, core2 sends and pays', async () => {
    const core2 = s.nodes[2]!;
    const post = async (path: string, token: string, body: unknown): Promise<any> => {
      const res = await fetch(`http://127.0.0.1:${core2.apiPort}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`core2 ${path} failed: ${res.status} ${await res.text()}`);
      return res.json();
    };

    const ts = Date.now();
    const agent = await post('/api/agent/register', core2.authToken, {
      name: `phase4-mode-b-${ts}`,
      framework: 'phase4-test',
    });
    expect(agent.mode).toBe('custodial');

    const name = `mode-b-${ts}`;
    const settled = await publishAndSettle(core2, async () => {
      await post('/api/knowledge-assets', agent.authToken, {
        contextGraphId: CONTEXT_GRAPH,
        name,
        quads: [{
          subject: `urn:test:mode-b:${ts}`,
          predicate: 'https://schema.org/name',
          object: `"${name}"`,
          graph: '',
        }],
        finalize: true,
        alsoShareSwm: true,
      });
      const published = await post(`/api/knowledge-assets/${encodeURIComponent(name)}/vm/publish`, agent.authToken, {
        contextGraphId: CONTEXT_GRAPH,
      });
      return { ...published, kaId: BigInt(published.kaId) };
    });

    expect(settled.author).toBe(agent.agentAddress.toLowerCase());
    expect(walletsOf(core2)).not.toContain(settled.author);
    expect(walletsOf(core2)).toContain(settled.sender);
    expect(settled.namedNode).toBe(core2.identityId);
    expectPaidByWallets(settled);
  }, 180_000);
});
