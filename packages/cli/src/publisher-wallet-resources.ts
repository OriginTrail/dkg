import {
  EVMChainAdapter, NoChainAdapter, withRpcUsageAdapterRole,
  type ChainAdapter, type ChainEventLogBindingSource,
} from '@origintrail-official/dkg-chain';
import type { RuntimeEvmChainConfig } from './runtime-chain-config.js';
import type { PublisherStartupAdmission } from './publisher-startup-admission.js';
import type { PublisherWalletsConfig } from './publisher-wallets.js';

/** Single construction boundary for every async-publisher wallet adapter. */
export function createPublisherWalletChain(
  chainBase: RuntimeEvmChainConfig | undefined,
  privateKey: string,
  chainEventLogBindingSource?: ChainEventLogBindingSource,
): EVMChainAdapter | NoChainAdapter {
  return chainBase
    ? withRpcUsageAdapterRole('publisher_wallet', () => new EVMChainAdapter({
      ...chainBase, privateKey, allowNoAdminSigner: true, chainEventLogBindingSource,
    }))
    : new NoChainAdapter();
}

export interface PublisherWalletResources<Publisher> {
  readonly wallets: Array<{
    address: string;
    identityId: bigint;
    chain: ChainAdapter;
    publisher: Publisher;
  }>;
  /** Idempotent: attempts every owned cleanup once, then reports all failures. */
  readonly dispose: () => void;
}

/** Own partial acquisition until success transfers the returned disposer to the runtime. */
export async function acquirePublisherWalletResources<Publisher>(args: {
  wallets: PublisherWalletsConfig['wallets'];
  startup: PublisherStartupAdmission;
  chainBase?: RuntimeEvmChainConfig;
  chainEventLogBindingSource?: ChainEventLogBindingSource;
  createPublisher: (
    wallet: PublisherWalletsConfig['wallets'][number], chain: ChainAdapter, identityId: bigint,
  ) => Publisher;
}): Promise<PublisherWalletResources<Publisher>> {
  const releases: Array<() => void> = [];
  const dispose = () => {
    const errors: unknown[] = [];
    for (const release of releases.splice(0)) {
      try { release(); } catch (error) { errors.push(error); }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Publisher wallet cleanup failed');
  };
  try {
    const wallets: PublisherWalletResources<Publisher>['wallets'] = [];
    for (const wallet of args.wallets) {
      args.startup.assertActive();
      const chain = createPublisherWalletChain(args.chainBase, wallet.privateKey, args.chainEventLogBindingSource);
      // The concrete factory owns the capability; the public ChainAdapter API
      // remains unchanged. NoChainAdapter owns no provider or background poller.
      if (chain instanceof EVMChainAdapter) releases.push(() => chain.destroy());
      const identityId = await args.startup.readIdentity(() => chain.getIdentityId());
      wallets.push({
        address: wallet.address, identityId, chain,
        publisher: args.createPublisher(wallet, chain, identityId),
      });
    }
    return { wallets, dispose };
  } catch (error) {
    try { dispose(); } catch { /* Acquisition error remains authoritative. */ }
    throw error;
  }
}
