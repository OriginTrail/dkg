import { vi } from 'vitest';
import { Contract, type JsonRpcProvider } from 'ethers';
import { EVMChainAdapter } from '@origintrail-official/dkg-chain';

/** Widen visibility only; super calls retain the actual adapter return contracts. */
class InitBoundary extends EVMChainAdapter {
  declare readonly providers: JsonRpcProvider[];
  override resolveContract(name: string, abiName?: string) { return super.resolveContract(name, abiName); }
  override resolveAssetStorage(name: string, abiName?: string) { return super.resolveAssetStorage(name, abiName); }
  override resolveAndAssignRandomSamplingPair() { return super.resolveAndAssignRandomSamplingPair(); }
  override startChainIndexRuntime() { return super.startChainIndexRuntime(); }
  override startHubRotationListener() { return super.startHubRotationListener(); }
}

/** Script external Hub/provider work while keeping adapter initialization and public methods real. */
export function scriptChainBoundary(adapter: EVMChainAdapter, address: string, nft: string) {
  // Factory-created instances already have these members; the bridge changes visibility only.
  const boundary = adapter as InitBoundary;
  const resolve = vi.spyOn(boundary, 'resolveContract').mockImplementation(async name =>
    new Contract(name === 'DKGPublishingConvictionNFT' ? nft : address, []));
  vi.spyOn(boundary, 'resolveAssetStorage').mockResolvedValue(new Contract(address, []));
  vi.spyOn(boundary, 'resolveAndAssignRandomSamplingPair').mockResolvedValue({
    rs: new Contract(address, []), rss: new Contract(address, []),
  });
  vi.spyOn(boundary, 'startChainIndexRuntime').mockImplementation(() => {});
  vi.spyOn(boundary, 'startHubRotationListener').mockResolvedValue(undefined);
  const send = vi.spyOn(boundary.providers[0]!, 'send').mockResolvedValue('0x64');
  return { resolve, send };
}
