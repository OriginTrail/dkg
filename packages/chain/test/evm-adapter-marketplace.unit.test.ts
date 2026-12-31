// SPDX-License-Identifier: Apache-2.0
/**
 * evm-adapter-marketplace.ts, without a chain:
 * - `decodeReceiptBatch`: a landed batch, read from the logs of its receipt.
 * - `listBuyerAccounts` and `grantDigest`: the adapter keeps its `BuyerAdded`
 *   scan between reads, so a repeat read covers only the new blocks and the
 *   last page, and with `buyerGrantsFile` between runs of the node.
 */
import { describe, expect, it } from 'vitest';
import { requestDomain, type MarketplaceChain } from '../src/marketplace.js';
import { ethers } from 'ethers';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { BUYER_SCAN_PAGE_BLOCKS } from '../src/evm-adapter-constants.js';
import type { EventScanFile } from '../src/incremental-event-scan.js';
import { decodeReceiptBatch } from '../src/evm-adapter-marketplace.js';

describe('decodeReceiptBatch', () => {
  const settlement = new ethers.Interface(loadAbi('QueryInferenceSettlement'));
  const SETTLEMENT = ethers.getAddress('0x00000000000000000000000000000000000000c1');

  it('reads the accepted batch and its landed groups, from the settlement only', () => {
    const log = (address: string, name: string, args: unknown[]) => ({ address, ...settlement.encodeEventLog(name, args) });
    const subscriptionId = ethers.keccak256('0x07');
    const logs = [
      log(SETTLEMENT, 'ReceiptsLanded', [subscriptionId, 0, 9, 2, 300n, 300n, 10n ** 18n, ethers.keccak256('0x08')]),
      log(SETTLEMENT, 'ReceiptsLanded', [subscriptionId, 1, 9, 1, 200n, 150n, 10n ** 18n, ethers.keccak256('0x09')]),
      log(ethers.getAddress('0x00000000000000000000000000000000000000c2'), 'ReceiptsLanded', [subscriptionId, 2, 9, 1, 1n, 1n, 1n, ethers.ZeroHash]),
      log(SETTLEMENT, 'ReceiptBatchAccepted', [9, ethers.keccak256('0x0a'), 3, 500n, 450n, 10n ** 18n]),
    ];
    expect(decodeReceiptBatch(logs, SETTLEMENT.toLowerCase())).toEqual({
      seller: 9n,
      batchDigest: ethers.keccak256('0x0a'),
      itemCount: 3,
      value: 500n,
      counted: 450n,
      stakeFactor18: 10n ** 18n,
      groups: [
        { subscriptionId, budgetIndex: 0, seller: 9n, itemCount: 2, value: 300n, counted: 300n, stakeFactor18: 10n ** 18n, groupDigest: ethers.keccak256('0x08') },
        { subscriptionId, budgetIndex: 1, seller: 9n, itemCount: 1, value: 200n, counted: 150n, stakeFactor18: 10n ** 18n, groupDigest: ethers.keccak256('0x09') },
      ],
    });
    expect(decodeReceiptBatch(logs.slice(0, 3), SETTLEMENT)).toBeNull();
  });
});

describe('listBuyerAccounts and grantDigest', () => {
  const BUYER = ethers.getAddress('0x00000000000000000000000000000000000000b1');
  const OTHER_BUYER = ethers.getAddress('0x00000000000000000000000000000000000000b2');
  const SUBSCRIPTIONS = ethers.getAddress('0x00000000000000000000000000000000000000a1');
  const REPLACEMENT = ethers.getAddress('0x00000000000000000000000000000000000000a2');
  const DEPLOYED = 10_000;
  const subscriptions = new ethers.Interface(loadAbi('ServiceSubscriptions'));
  const topic = (value: bigint | string) => ethers.zeroPadValue(typeof value === 'bigint' ? ethers.toBeHex(value) : value, 32);
  /** The digest a grant's event carries here: one per account and nonce. */
  const digestOf = (accountId: bigint, nonce: bigint) => ethers.id(`${accountId}:${nonce}`);
  const buyerAdded = (accountId: bigint, blockNumber: number, buyer = BUYER, address = SUBSCRIPTIONS, nonce = 0n) => (
    { address, blockNumber, ...subscriptions.encodeEventLog('BuyerAdded', [accountId, buyer, digestOf(accountId, nonce), 1n, 2n, nonce]) }
  );

  interface FakeChain {
    head: number;
    logs: Array<ReturnType<typeof buyerAdded>>;
    /** The Hub's ServiceSubscriptions address, and each address's deploy block (a deploy-block search that fell back to genesis gives 0). */
    subscriptions?: string;
    deployedAt?: Record<string, number>;
  }

  /**
   * An adapter built as the node builds one, whose chain is `logs` up to `chain.head`. It records each page
   * it reads, by contract, and each lookup it makes. Only the chain reads are stubbed: the scan it keeps is
   * the adapter's own.
   */
  function adapterOver(chain: FakeChain, { chainId = 'evm:8453', file }: { chainId?: string; file?: EventScanFile } = {}) {
    const pages: Array<[number, number]> = [];
    const pagesByContract = new Map<string, Array<[number, number]>>();
    const lookups = { deployBlock: 0, head: 0 };
    const contractAt = (address: string) => ({
      getAddress: async () => address,
      interface: subscriptions,
      filters: { BuyerAdded: (_accountId: unknown, buyer: string) => ({ buyer }) },
    });
    const real = new EVMChainAdapter({
      rpcUrl: 'http://127.0.0.1:1',
      privateKey: `0x${'11'.repeat(32)}`,
      hubAddress: '0x0000000000000000000000000000000000000001',
      chainId,
      ...(file ? { buyerGrantsFile: file } : {}),
      allowNoAdminSigner: true,
      staticNetwork: false,
    });
    const adapter = Object.assign(real, {
      init: async () => undefined,
      resolveContract: async () => contractAt(chain.subscriptions ?? SUBSCRIPTIONS),
      resolveContractDeployBlock: async (address: string) => {
        lookups.deployBlock += 1;
        const fromBlock = chain.deployedAt?.[address] ?? DEPLOYED;
        return { fromBlock, head: chain.head, scanProviders: [], ...(fromBlock === 0 ? { degradedFromGenesis: true } : {}) };
      },
      resolveLogScanHead: async () => {
        lookups.head += 1;
        return { head: chain.head, scanProviders: [] };
      },
      queryEventLogsPage: async (contract: { getAddress(): Promise<string> }, filter: { buyer: string }, lo: number, hi: number) => {
        const address = await contract.getAddress();
        pages.push([lo, hi]);
        pagesByContract.set(address, [...(pagesByContract.get(address) ?? []), [lo, hi]]);
        const logs = chain.logs.filter((l) => l.address === address && l.topics[2] === topic(filter.buyer)
          && l.blockNumber >= lo && l.blockNumber <= hi);
        return { logs, provider: {} };
      },
    }) as unknown as Required<Pick<MarketplaceChain, 'listBuyerAccounts' | 'grantDigest'>>;
    return { adapter, pages, pagesByContract, lookups };
  }

  /** The file of one node, as each of its runs finds it. */
  function fileOfANode() {
    const file = {
      text: undefined as string | undefined,
      reads: 0,
      read: async () => {
        file.reads += 1;
        if (file.text === undefined) throw new Error('no such file');
        return file.text;
      },
      write: async (text: string) => { file.text = text; },
    };
    return file;
  }

  it('answers both from one scan: the second asks only for the last page again', async () => {
    const chain = { head: 49_999, logs: [buyerAdded(7n, 12_345), buyerAdded(7n, 23_456, BUYER, SUBSCRIPTIONS, 1n), buyerAdded(3n, 34_567)] };
    const { adapter, pages } = adapterOver(chain);
    // Each account once, in order, though one has two grants.
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([3n, 7n]);
    expect(pages).toHaveLength(4);
    expect(await adapter.grantDigest(7n, BUYER, 0n)).toBe(digestOf(7n, 0n));
    expect(pages).toHaveLength(5);

    const together = adapterOver(chain);
    expect(await Promise.all([together.adapter.listBuyerAccounts(BUYER), together.adapter.grantDigest(7n, BUYER, 1n)]))
      .toEqual([[3n, 7n], digestOf(7n, 1n)]);
    expect(together.pages).toHaveLength(4);
  });

  it('goes on after a restart from its file, for the accounts and for the digests', async () => {
    const file = fileOfANode();
    const chain = { head: 49_999, logs: [buyerAdded(7n, 12_345), buyerAdded(7n, 23_456, BUYER, SUBSCRIPTIONS, 1n)] };
    const first = adapterOver(chain, { file });
    expect(await first.adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
    expect(first.pages).toHaveLength(4);

    chain.head = 50_100;
    chain.logs.push(buyerAdded(9n, 50_050));
    const second = adapterOver(chain, { file });
    expect(await second.adapter.listBuyerAccounts(BUYER)).toEqual([7n, 9n]);
    expect(second.pages).toEqual([[40_000, 49_999], [50_000, 50_100]]);
    expect(await second.adapter.grantDigest(7n, BUYER, 0n)).toBe(digestOf(7n, 0n));
    expect(await second.adapter.grantDigest(7n, BUYER, 1n)).toBe(digestOf(7n, 1n));
    expect(await second.adapter.grantDigest(9n, BUYER, 0n)).toBe(digestOf(9n, 0n));
    expect(await second.adapter.grantDigest(9n, BUYER, 1n)).toBeNull();
    // No search for the deployment block: the file holds where the scan started.
    expect(second.lookups.deployBlock).toBe(0);
  });

  it('has read the file before its first request for logs, and reads it once', async () => {
    const file = fileOfANode();
    const { adapter, pages } = adapterOver({ head: 20_000, logs: [] }, { file });
    const read = file.read;
    const pagesBefore: number[] = [];
    file.read = async () => { pagesBefore.push(pages.length); return read(); };
    await adapter.listBuyerAccounts(BUYER);
    await adapter.grantDigest(7n, BUYER, 0n);
    expect(pagesBefore).toEqual([0]);
  });

  it.each([
    { what: 'moves', deep: 60, to: 20 }, { what: 'removes', deep: 60, to: undefined },
    { what: 'moves', deep: 9_000, to: 8_000 }, { what: 'removes', deep: 9_000, to: undefined },
  ])('forgets a grant that a reorg $what $deep blocks deep, and so does its file', async ({ deep, to }) => {
    const file = fileOfANode();
    const head = 49_999;
    const chain: FakeChain = { head, logs: [buyerAdded(7n, 12_345), buyerAdded(9n, head - deep)] };
    const first = adapterOver(chain, { file });
    expect(await first.adapter.listBuyerAccounts(BUYER)).toEqual([7n, 9n]);

    // The reorg: the grant is gone, or in a later block with the next nonce.
    chain.logs = [buyerAdded(7n, 12_345), ...(to === undefined ? [] : [buyerAdded(9n, head - to, BUYER, SUBSCRIPTIONS, 1n)])];
    // Then the chain goes on by more than a page, which the node reads and saves.
    chain.head = head + BUYER_SCAN_PAGE_BLOCKS + 500;
    const accounts = to === undefined ? [7n] : [7n, 9n];
    const moved = to === undefined ? null : digestOf(9n, 1n);
    expect(await first.adapter.listBuyerAccounts(BUYER)).toEqual(accounts);

    const second = adapterOver(chain, { file });
    expect(await second.adapter.listBuyerAccounts(BUYER)).toEqual(accounts);
    expect(await second.adapter.grantDigest(9n, BUYER, 0n)).toBeNull();
    expect(await second.adapter.grantDigest(9n, BUYER, 1n)).toBe(moved);
    expect(second.pages[0]![0]).toBeGreaterThan(head);
  });

  it.each([
    ['an account that is no number', { accountId: '0x7' }], ['an account as a number', { accountId: 7 }], ['no nonce', { nonce: undefined }],
    ['a digest cut short', { digest: '0x12' }],
  ])('reads the grants again when its file holds one with %s', async (_what, wrong) => {
    const file = fileOfANode();
    const chain = { head: 49_999, logs: [buyerAdded(7n, 12_345)] };
    await adapterOver(chain, { file }).adapter.listBuyerAccounts(BUYER);
    const held = JSON.parse(file.text!) as Record<string, { events: Array<{ item: object }> }>;
    const [scan] = Object.values(held);
    scan!.events[0]!.item = { ...scan!.events[0]!.item, ...wrong };
    file.text = JSON.stringify(held);

    const { adapter, pages } = adapterOver(chain, { file });
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
    expect(await adapter.grantDigest(7n, BUYER, 0n)).toBe(digestOf(7n, 0n));
    expect(pages[0]).toEqual([DEPLOYED, 19_999]);
  });

  it('starts over on another chain, though the contract and the buyer have the same addresses there', async () => {
    const file = fileOfANode();
    const base = adapterOver({ head: 49_999, logs: [buyerAdded(7n, 12_345)] }, { file });
    expect(await base.adapter.listBuyerAccounts(BUYER)).toEqual([7n]);

    const gnosis = adapterOver({ head: 49_999, logs: [buyerAdded(9n, 11_111)] }, { chainId: 'evm:100', file });
    expect(await gnosis.adapter.listBuyerAccounts(BUYER)).toEqual([9n]);
    expect(gnosis.pages[0]).toEqual([DEPLOYED, 19_999]);
  });

  it.each(['31337', 'evm:31337'])('keeps no file of a local test chain (%s), which can start over with the same addresses', async (chainId) => {
    const file = fileOfANode();
    const { adapter } = adapterOver({ head: 49_999, logs: [buyerAdded(7n, 12_345)] }, { chainId, file });
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
    expect(file.reads).toBe(0);
    expect(file.text).toBeUndefined();
  });

  it('keeps the scan between reads: a repeat read covers only the new blocks and the last page', async () => {
    const chain = { head: 20_000, logs: [buyerAdded(7n, 12_345)] };
    const { adapter, pages, lookups } = adapterOver(chain);
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
    expect(pages).toEqual([[10_000, 19_999], [20_000, 20_000]]);
    expect(lookups).toEqual({ deployBlock: 1, head: 0 });

    pages.length = 0;
    chain.head = 20_010;
    chain.logs.push(buyerAdded(9n, 20_005));
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n, 9n]);
    expect(pages).toEqual([[20_001 - BUYER_SCAN_PAGE_BLOCKS, 20_000], [20_001, 20_010]]);
    // A repeat read only looks up the head.
    expect(lookups).toEqual({ deployBlock: 1, head: 1 });
  });

  it('does not search for the deploy block again after a read that fell back to genesis', async () => {
    const chain = { head: 25_000, logs: [buyerAdded(7n, 12_345)], deployedAt: { [SUBSCRIPTIONS]: 0 } };
    const { adapter, pages, lookups } = adapterOver(chain);
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
    expect(pages[0]).toEqual([0, 9_999]);
    pages.length = 0;
    chain.head = 25_005;
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
    expect(lookups).toEqual({ deployBlock: 1, head: 1 });
    expect(pages).toEqual([[25_001 - BUYER_SCAN_PAGE_BLOCKS, 25_000], [25_001, 25_005]]);
  });

  it('drops an account whose only BuyerAdded a reorg removed from the tail', async () => {
    const chain = { head: 20_000, logs: [buyerAdded(7n, 12_345), buyerAdded(9n, 19_990)] };
    const { adapter } = adapterOver(chain);
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n, 9n]);
    chain.logs = chain.logs.filter((l) => l.blockNumber !== 19_990);
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
  });

  it('gives each adapter a scan of its own', async () => {
    const chain = { head: 20_000, logs: [buyerAdded(7n, 12_345)] };
    const first = adapterOver(chain);
    await first.adapter.listBuyerAccounts(BUYER);
    const second = adapterOver(chain);
    await second.adapter.listBuyerAccounts(BUYER);
    expect(second.pages[0]).toEqual([DEPLOYED, 19_999]);
  });

  it('keeps a scan per buyer: another buyer reads from the deployment and gets only its own accounts', async () => {
    const chain = { head: 20_000, logs: [buyerAdded(7n, 12_345), buyerAdded(9n, 10_000, OTHER_BUYER)] };
    const { adapter, pages } = adapterOver(chain);
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
    pages.length = 0;
    // Buyer B's account is older than the reorg tail of A's scan, so a scan shared with A would miss it.
    expect(await adapter.listBuyerAccounts(OTHER_BUYER)).toEqual([9n]);
    expect(pages).toEqual([[DEPLOYED, 19_999], [20_000, 20_000]]);
    // And A's next read still covers only its tail.
    pages.length = 0;
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
    expect(pages).toEqual([[20_001 - BUYER_SCAN_PAGE_BLOCKS, 20_000]]);
  });

  it('keeps a scan per contract: a replacement ServiceSubscriptions is read from its own deployment', async () => {
    const chain: FakeChain = {
      head: 20_000,
      logs: [buyerAdded(7n, 12_345), buyerAdded(11n, 16_000, BUYER, REPLACEMENT)],
      deployedAt: { [SUBSCRIPTIONS]: DEPLOYED, [REPLACEMENT]: 15_000 },
    };
    const { adapter, pagesByContract } = adapterOver(chain);
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([7n]);
    // The Hub now names a replacement contract.
    chain.subscriptions = REPLACEMENT;
    expect(await adapter.listBuyerAccounts(BUYER)).toEqual([11n]);
    expect(pagesByContract.get(REPLACEMENT)).toEqual([[15_000, 20_000]]);
  });
});

it('lazily probes end, opening and intermediate storage bindings once per landing height', async () => {
  const hubAddress = ethers.getAddress(ethers.toBeHex(1, 20));
  const before = ethers.getAddress(ethers.toBeHex(2, 20));
  const after = ethers.getAddress(ethers.toBeHex(3, 20));
  const hub = new ethers.Contract(hubAddress, loadAbi('Hub'));
  const middle = ethers.getAddress(ethers.toBeHex(4, 20));
  const reads: number[] = [];
  const events: number[] = [];
  const runner = {
    getLogs: async (filter: ethers.Filter) => {
      events.push(Number(filter.fromBlock));
      expect(filter).toMatchObject({ address: hubAddress, toBlock: filter.fromBlock });
      const rotation = (name: string, address: string) => hub.interface.encodeEventLog('ContractChanged', [name, address]);
      const event = rotation('QueryInferenceStorage', middle);
      expect(filter.topics?.[0]).toContain(event.topics[0]);
      return [rotation('Other', ethers.ZeroAddress), event];
    },
    call: async (tx: ethers.TransactionRequest) => {
      reads.push(Number(tx.blockTag));
      expect(tx.to).toBe(hubAddress);
      expect(hub.interface.decodeFunctionData('getContractAddress', tx.data!)[0]).toBe('QueryInferenceStorage');
      return hub.interface.encodeFunctionResult('getContractAddress', [Number(tx.blockTag) < 100 ? before : after]);
    },
  };
  const adapter = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:1', hubAddress, privateKey: '0x' + '11'.repeat(32), chainId: 'evm:31337', allowNoAdminSigner: true, staticNetwork: false,
  });
  Object.assign(adapter, {
    init: async () => undefined, contracts: { hub }, getEvmChainId: async () => 31337n,
    readTipProvider: (_label: string, read: (provider: typeof runner) => unknown) => read(runner),
  });
  const candidates = [];
  for await (const domain of adapter.marketplaceDomainHistory!([100, 100, 99])) {
    candidates.push(domain);
    if (candidates.length === 1) expect(reads).toEqual([100]);
    if (candidates.length < 3) expect(events).toEqual([]);
  }
  expect(candidates).toEqual([after, before, middle].map(storage => requestDomain(31337n, storage)));
  expect(reads).toEqual([100, 99, 98]);
  expect(events).toEqual([100, 99]);
});

it('recovers from rotation logs without archive state and retains each cause on exhaustion', async () => {
  const hubAddress = ethers.getAddress(ethers.toBeHex(1, 20));
  const storage = ethers.getAddress(ethers.toBeHex(5, 20));
  const hub = new ethers.Contract(hubAddress, loadAbi('Hub'));
  const event = hub.interface.encodeEventLog('ContractChanged', ['QueryInferenceStorage', storage]);
  const offline = new Error('archive unavailable');
  const failedLog = new Error('invalid log response');
  const reads: number[] = [];
  const runner = {
    call: async (tx: ethers.TransactionRequest) => { reads.push(Number(tx.blockTag)); throw offline; },
    getLogs: async (filter: ethers.Filter) => {
      if (filter.fromBlock === 101) throw failedLog;
      return [event];
    },
  };
  const adapter = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:1', hubAddress, privateKey: '0x' + '11'.repeat(32), chainId: 'evm:31337', allowNoAdminSigner: true, staticNetwork: false,
  });
  Object.assign(adapter, {
    init: async () => undefined, contracts: { hub }, getEvmChainId: async () => 31337n,
    readTipProvider: (_label: string, read: (provider: typeof runner) => unknown) => read(runner),
  });
  const found = [];
  for await (const candidate of adapter.marketplaceDomainHistory!([100, 101])) {
    found.push(candidate);
    break;
  }
  expect(reads).toEqual([100, 99]);
  expect(found).toEqual([requestDomain(31337n, storage)]);
  const history = adapter.marketplaceDomainHistory!([101])[Symbol.asyncIterator]();
  await expect(history.next()).rejects.toMatchObject({
    name: 'AggregateError',
    errors: [
      { message: 'Hub storage binding at block 101', cause: offline },
      { message: 'Hub storage binding at block 100', cause: offline },
      { message: 'Hub rotation logs at block 101', cause: failedLog },
    ],
  });
});
