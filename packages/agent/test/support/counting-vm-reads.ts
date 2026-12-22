import { EVMChainAdapter, withRpcRequestContext } from '@origintrail-official/dkg-chain';
import { checkedRuntimeAdapter } from '../../../chain/test/fixtures/request-counting-adapter.js';

export async function countingReads(aggregate: () => Promise<void>, direct?: () => Promise<void>) {
  const { adapter, requests } = await checkedRuntimeAdapter(config => new EVMChainAdapter(config),
    run => withRpcRequestContext({ requestClass: 'background' }, run), aggregate, direct);
  const read = (kaId: bigint, signal?: AbortSignal) => withRpcRequestContext({ requestClass: 'background' },
    () => adapter.getLatestMerkleRoot(kaId, { signal }));
  return { requests, read };
}
