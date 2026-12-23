import { LocalNode, buyer, chain, until } from './network.js';
import { connect } from './approve.js';
import { documents } from './documents.js';
import { openBuyer, services } from './market.js';
import { installSearch } from './providers.js';
import { discover } from './coordinator.js';
import { subscription } from './funding.js';
import { participants } from './proof.js';

const c = await chain();
try {
  await connect(c);
  await openBuyer();
  await documents(3);
  await documents(4);
  const deployment = await installSearch(c);
  const edge = new LocalNode(buyer);
  await until('both providers in the buyer graph', async () => {
    const rows = await discover(edge, deployment);
    if (
      rows.length === deployment.providers.length &&
      deployment.providers.every((p) =>
        rows.some((row) => row.serviceId === p.serviceId && row.provider === p.provider),
      )
    )
      return true;
  });
  const network = await participants(c);
  const funding = await subscription(c, deployment, true);
  await until('the funded marketplace gateway', async () => {
    const available = await services();
    if (funding.budgets.every((b) => available.some((s) => s.service_id === b.serviceId && s.funded)))
      return true;
  });
  console.log('Verified', network.nodes.length, 'nodes on Hardhat', network.chainId);
  console.log('Subscription', funding.id, 'funded in block', funding.block);
  console.log(funding.budgets.length, 'service budgets,', funding.valueTrac, 'local test TRAC in total.');
} finally {
  c.rpc.destroy();
}
