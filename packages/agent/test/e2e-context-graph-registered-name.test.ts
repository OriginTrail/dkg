/**
 * E2E: two nodes of one owner register the same Context Graph on the real
 * contracts, each through its own EVM adapter and with the same wallet.
 *
 * `ensure-registered-for-publish.test.ts` has the cases of the name lookup, but
 * its nodes share one MockChainAdapter. Only this file shows that the lookup, the
 * read of the registration that was found and the deposit fit together on a chain.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Contract, Wallet, ethers } from 'ethers';
import { RealChainAgents, type RealChainNode } from './_helpers/real-chain-agent.js';
import {
  HARDHAT_KEYS, createProvider, getSharedContext, revertSnapshot, takeSnapshot,
} from '../../chain/test/evm-test-context.js';
import { mintTokens } from '../../chain/test/hardhat-harness.js';

const DEPOSIT = ethers.parseEther('100');
const provider = createProvider();
const wallet = new Wallet(HARDHAT_KEYS.CORE_OP).address;

let snapshot: string;
let token: Contract;
let graphs: Contract;

beforeAll(async () => {
  snapshot = await takeSnapshot();
  const { hubAddress } = getSharedContext();
  const hub = new Contract(hubAddress, [
    'function getContractAddress(string) view returns (address)',
    'function getAssetStorageAddress(string) view returns (address)',
  ], provider);
  token = new Contract(await hub.getContractAddress('Token'), ['function balanceOf(address) view returns (uint256)'], provider);
  graphs = new Contract(await hub.getAssetStorageAddress('ContextGraphStorage'), ['function getLatestContextGraphId() view returns (uint256)'], provider);
  const settings = new Contract(
    await hub.getContractAddress('ParametersStorage'),
    ['function setContextGraphRegistrationDeposit(uint96) external'],
    new Wallet(HARDHAT_KEYS.DEPLOYER, provider),
  );
  await (await settings.setContextGraphRegistrationDeposit(DEPOSIT)).wait();
  await mintTokens(provider, hubAddress, HARDHAT_KEYS.DEPLOYER, wallet, DEPOSIT * 10n);
});
afterAll(async () => { await revertSnapshot(snapshot); });

const nodes = new RealChainAgents();
afterEach(() => nodes.stopAll());

/** How many graphs the chain has, and what the wallet paid since `before`. */
async function chainState(): Promise<{ registered: bigint; balance: bigint }> {
  return { registered: await graphs.getLatestContextGraphId(), balance: await token.balanceOf(wallet) };
}

async function nodeWithGraph(name: string, id: string, accessPolicy: 0 | 1): Promise<RealChainNode> {
  const node = await nodes.startNode(name, HARDHAT_KEYS.CORE_OP);
  await node.agent.createContextGraph({ id, name: id, description: '', accessPolicy, callerAgentAddress: node.address });
  return node;
}

describe('one graph on two nodes with the same wallet, on a real chain', () => {
  it.each([['public', 0], ['private', 1]] as const)('is registered and paid once (%s)', async (kind, accessPolicy) => {
    const id = `${wallet}/two-nodes-${kind}`;
    const [first, second] = [await nodeWithGraph('First', id, accessPolicy), await nodeWithGraph('Second', id, accessPolicy)];
    // The second node has just seen the name free, and may repeat that for 30 seconds.
    await expect(second.chain.resolveContextGraphIdByNameHash(ethers.id(id))).resolves.toBeNull();
    const before = await chainState();

    const { onChainId } = await first.agent.registerContextGraph(id, { callerAgentAddress: first.address });
    const paid = await chainState();
    expect(paid).toEqual({ registered: before.registered + 1n, balance: before.balance - DEPOSIT });

    await expect(second.agent.registerContextGraph(id, { callerAgentAddress: second.address }))
      .resolves.toEqual({ onChainId, alreadyOnChain: true });
    expect(await chainState()).toEqual(paid);
    await expect(second.agent.getContextGraphOnChainId(id)).resolves.toBe(onChainId);
  }, 120_000);

  it('is not registered a third time when its name has two numbers already', async () => {
    const id = `${wallet}/two-numbers`;
    const node = await nodeWithGraph('Third', id, 0);
    for (let times = 0; times < 2; times += 1) {
      await node.chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1, nameHash: ethers.id(id) });
    }
    const before = await chainState();

    await expect(node.agent.registerContextGraph(id, { callerAgentAddress: node.address }))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_TAKEN', message: expect.stringMatching(/more than one number/) });
    expect(await chainState()).toEqual(before);
  }, 120_000);
});
