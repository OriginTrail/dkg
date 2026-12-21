import { type EventLog, formatEther } from 'ethers';
import { LocalNode, buyer, market, type Chain } from './network.js';
import { price } from './approve.js';
import type { Deployment } from './providers.js';

const allowance = 100n * price;
export async function subscription(c: Chain, d: Deployment, create = false) {
  const node = new LocalNode(buyer);
  const { buyerWallet, epoch } = await node.status();
  if (epoch !== d.epoch || c.hubAddress !== d.hub || (await c.clock.getCurrentEpoch()) !== BigInt(epoch))
    throw new Error('New deployment or epoch. Register current offers.');
  const id = String(await c.subscriptions.subscriptionIdOf(buyerWallet, epoch)).toLowerCase();
  const ids = [...new Set([...d.providers, ...d.data.documents].map((o) => o.serviceId))].sort();
  const total = BigInt(ids.length) * allowance;
  if (!(await c.storage.subscriptionExists(id))) {
    if (!create) throw new Error('No funded subscription. Run setup to fund the current epoch.');
    const request = {
      epoch: 'current',
      source: { kind: 'wallet' },
      services: ids.map((serviceId) => ({
        serviceId,
        serviceClass: 'query',
        value: String(allowance),
        maxPricePerUnit: String(price),
      })),
    };
    const preview = await node.api<{ epoch: number; value: string; cost: string; refusal?: unknown }>(
      market + '/subscriptions/preview',
      request,
    );
    if (
      preview.refusal ||
      preview.epoch !== epoch ||
      BigInt(preview.value) !== total ||
      BigInt(preview.cost) !== total
    )
      throw new Error('Subscription preview differs from the local plan: ' + JSON.stringify(preview.refusal));
    await node.api(market + '/subscriptions', request);
  }
  const funded = await c.storage.getSubscription(id);
  const budgets = await c.storage.getBudgets(id);
  const contracts = (await c.walletSubscriptions.queryFilter(
    c.walletSubscriptions.filters.SubscriptionFunded(id),
    0,
    'latest',
  )) as EventLog[];
  if (
    contracts.length !== 1 ||
    funded.buyer.toLowerCase() !== buyerWallet.toLowerCase() ||
    funded.value !== total ||
    funded.cost !== total ||
    Number(funded.epoch) !== epoch ||
    contracts[0].args.value !== total ||
    budgets.length !== ids.length ||
    ids.some(
      (service) =>
        !budgets.some(
          (b: { serviceId: string; value: bigint; maxPricePerUnit: bigint }) =>
            b.serviceId.toLowerCase() === service && b.value === allowance && b.maxPricePerUnit === price,
        ),
    )
  )
    throw new Error('On-chain funding does not match the approved services');
  return {
    id,
    buyer: buyerWallet,
    epoch,
    value: String(funded.value),
    valueTrac: formatEther(funded.value),
    price: String(price),
    tx: contracts[0].transactionHash,
    block: contracts[0].blockNumber,
    budgets: budgets.map(
      (b: { serviceId: string; value: bigint; maxPricePerUnit: bigint }, index: number) => ({
        index,
        serviceId: b.serviceId.toLowerCase(),
        value: String(b.value),
        maxPricePerUnit: String(b.maxPricePerUnit),
      }),
    ) as { index: number; serviceId: string; value: string; maxPricePerUnit: string }[],
  };
}

export async function countCalls(epoch: number) {
  const ledger = await new LocalNode(buyer).api<{ statements: { epoch: number; calls: number }[] }>(
    market + '/statements',
  );
  const statement = ledger.statements.find((s) => s.epoch === epoch);
  if (!statement || !Number.isSafeInteger(statement.calls)) throw new Error('Missing buyer statement');
  return statement.calls;
}
