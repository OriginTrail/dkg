import { EVMChainAdapter, withRpcRequestContext } from '@origintrail-official/dkg-chain';
import { countingAdapterConfig, instrumentAdapter } from '../../../chain/test/fixtures/request-counting-adapter.js';

export async function countingReads(aggregate: () => Promise<void>, direct?: () => Promise<void>) {
  let armed = false;
  const { adapter, requests } = instrumentAdapter(new EVMChainAdapter(countingAdapterConfig()),
    async () => { if (armed) await aggregate(); }, async () => { if (armed) await direct?.(); });
  const read = (kaId: bigint, signal?: AbortSignal) => withRpcRequestContext({ requestClass: 'background' },
    () => adapter.getLatestMerkleRoot(kaId, { signal }));
  await read(1n);
  await new Promise(resolve => setImmediate(resolve));
  requests.length = 0;
  armed = true;
  return { requests, read };
}
