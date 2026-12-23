import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { concat, formatEther, getBytes, hexlify, keccak256, toUtf8Bytes, type EventLog } from 'ethers';
import {
  hashQueryInferenceReceipt,
  hashServiceRequest,
  receiptsDigest,
  requestDomain,
} from '@origintrail-official/dkg-chain';
import { requestFromWire, receiptFromWire, type ReconciledRow } from '@origintrail-official/dkg-marketplace';
import { LocalNode, buyer, sellers, market, until, type Chain } from './network.js';
import { price } from './approve.js';
import type { subscription } from './funding.js';

type Funding = Awaited<ReturnType<typeof subscription>>;
type Expected = { callId: string; serviceId: string; seller: number };
type Activity = Expected & { state: string; outcome: string; units: number; value: string };

export async function participants(c: Chain) {
  const nodes = await Promise.all(
    [...sellers, buyer].map(async (num) => {
      const node = new LocalNode(num);
      const [peer, status] = await Promise.all([node.node(), node.status()]);
      const core = num !== buyer;
      if (
        !peer.peerId ||
        peer.connectedPeers < 1 ||
        status.role !== (core ? 'core' : 'edge') ||
        status.selling !== core ||
        status.buying === core ||
        (core && (!status.identityId || !(await c.table.nodeExists(status.identityId))))
      )
        throw new Error('Unexpected marketplace role, peer count or membership on node ' + num);
      return {
        num,
        role: status.role,
        identityId: status.identityId,
        peerId: peer.peerId,
        connectedPeers: peer.connectedPeers,
        api: node.url,
      };
    }),
  );
  if (
    new Set(nodes.map((n) => n.peerId)).size !== nodes.length ||
    new Set(nodes.filter((n) => n.role === 'core').map((n) => n.identityId)).size !== sellers.length
  )
    throw new Error('Duplicate participant');
  const head = await c.rpc.getBlock('latest');
  if (!head) throw new Error('No local chain head');
  return {
    chainId: Number((await c.rpc.getNetwork()).chainId),
    client: c.client,
    hub: c.hubAddress,
    block: head.number,
    blockHash: head.hash,
    settlement: await c.settlement.getAddress(),
    nodes,
  };
}

// The CLI derives each seller execution IRI from the marketplace request digest.
// Keep the demo independent of the CLI's internal module graph.
export function sellerExecution(digest: string) {
  const bytes = getBytes(keccak256(concat([toUtf8Bytes('dkg-call-invocation:'), digest]))).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const id = hexlify(bytes).slice(2);
  return (
    'urn:sr:execution:' +
    [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-')
  );
}

async function sellerNode(seller: number) {
  for (const n of sellers) {
    const node = new LocalNode(n);
    if ((await node.status()).identityId === seller) return node;
  }
  throw new Error('Seller is not a member of this devnet');
}

// Read only the matching receipt and the execution status. Never export the
// buyer's ledger, signatures, auth material, or the seller's program inputs.
export async function evidence(c: Chain, funding: Funding, expected: Expected) {
  const { callId, serviceId, seller } = expected;
  const edge = new LocalNode(buyer);
  const source = readFileSync(join(edge.dir, 'marketplace/buyer-ledger.jsonl'), 'utf8');
  const record = source
    .trim()
    .split('\n')
    .reverse()
    .map((line) => JSON.parse(line))
    .find((x) => x.type === 'call' && x.callId === callId && x.receipt);
  if (!record) throw new Error('Missing buyer receipt for ' + callId);
  const domain = requestDomain(31337, await c.qis.getAddress());
  const request = requestFromWire(record.request);
  const receipt = receiptFromWire(record.receipt);
  const receiptDigest = hashQueryInferenceReceipt(domain, receipt);
  const budgetIndex = funding.budgets.find((b) => b.serviceId === serviceId)?.index;
  if (
    budgetIndex === undefined ||
    record.budgetIndex !== budgetIndex ||
    request.subscriptionId !== funding.id ||
    request.serviceId !== serviceId ||
    request.seller !== BigInt(seller) ||
    hashServiceRequest(domain, request) !== callId ||
    receipt.requestDigest !== callId ||
    receipt.units !== 1n ||
    receipt.valueWei !== price ||
    receiptDigest !== record.receiptDigest
  )
    throw new Error('Receipt differs from the authorized call');
  const node = await sellerNode(seller);
  const execution = sellerExecution(callId);
  const db = new DatabaseSync(join(node.dir, 'semantic-runtime.sqlite'), { readOnly: true });
  try {
    const status = db.prepare('SELECT status FROM execution WHERE execution_id=?').get(execution)?.status;
    if (status !== 'completed') throw new Error('Missing completed seller execution ' + execution);
    return {
      callId,
      serviceId,
      seller,
      budgetIndex,
      execution,
      status,
      receiptDigest,
      resultCommitment: receipt.resultCommitment,
      value: String(receipt.valueWei),
      valueTrac: formatEther(receipt.valueWei),
    };
  } finally {
    db.close();
  }
}

type Proof = Awaited<ReturnType<typeof evidence>>;

// Flush only the requested local sellers. The walkthrough starts with an empty
// queue and makes one call per budget, so a single receipt must explain each
// group. Never attribute a batch with other calls to this run.
export async function land(sellerIds: number[]) {
  for (const id of new Set(sellerIds)) {
    const node = await sellerNode(id);
    const state = await node.api<{ ledger: { heldValue: string }; scoredThisEpoch: boolean }>(
      market + '/seller',
    );
    if (BigInt(state.ledger.heldValue) === 0n) continue;
    if (!state.scoredThisEpoch) throw new Error('Seller not yet eligible to land receipts: ' + id);
    await node.api(market + '/seller/land', {});
  }
}

export async function verifySettlement(c: Chain, funding: Funding, calls: Proof[], fromBlock: number) {
  const edge = new LocalNode(buyer);
  const events = (await c.settlement.queryFilter(
    c.settlement.filters.ReceiptsLanded(funding.id),
    fromBlock,
    'latest',
  )) as EventLog[];
  if (new Set(calls.map((x) => x.callId)).size !== calls.length || !calls.length)
    throw new Error('Invalid receipt set');
  const groups = await Promise.all(
    calls.map(async (call) => {
      const digest = receiptsDigest([call.receiptDigest]);
      const hits = events.filter(
        (e) =>
          e.args.groupDigest === digest &&
          e.args.seller === BigInt(call.seller) &&
          Number(e.args.budgetIndex) === call.budgetIndex &&
          e.args.itemCount === 1n &&
          e.args.value === BigInt(call.value) &&
          e.args.counted === e.args.value,
      );
      if (hits.length !== 1) throw new Error('Missing unique ReceiptsLanded event for ' + call.callId);
      const [event] = hits;
      const tx = event.transactionHash;
      const receipt = await c.rpc.getTransactionReceipt(tx);
      if (receipt?.status !== 1 || receipt.blockHash !== event.blockHash)
        throw new Error('Unconfirmed settlement ' + tx);
      return {
        ...call,
        tx,
        block: event.blockNumber,
        blockHash: event.blockHash,
        groupDigest: digest,
        txStatus: receipt.status,
      };
    }),
  );
  await until(
    'the Edge ledger to match the chain',
    async () => {
      const [report, activity] = await Promise.all([
        edge.api<{ rows: ReconciledRow[] }>(market + '/reconciliation?epoch=' + funding.epoch),
        edge.api<{ calls: Activity[] }>(market + '/activity?epoch=' + funding.epoch),
      ]);
      if (
        groups.every(
          (g) =>
            report.rows.some(
              (r) =>
                r.serviceId === g.serviceId &&
                r.seller === g.seller &&
                r.subscriptionId === funding.id &&
                r.budgetIndex === g.budgetIndex &&
                r.held.count === 0 &&
                r.landed.matched === r.landed.count &&
                r.landed.txs.includes(g.tx),
            ) &&
            activity.calls.some(
              (a) =>
                a.callId === g.callId &&
                a.seller === g.seller &&
                a.serviceId === g.serviceId &&
                a.state === 'landed' &&
                a.outcome === 'answered' &&
                a.units === 1 &&
                a.value === g.value,
            ),
        )
      )
        return true;
    },
    30_000,
  );
  const total = groups.reduce((v, g) => v + BigInt(g.value), 0n);
  return { groups, totalWei: String(total), totalTrac: formatEther(total), matched: groups.length };
}
