// SPDX-License-Identifier: Apache-2.0
import { isAddress, ZeroAddress } from 'ethers';
import type { RecoveryBinding } from '@origintrail-official/dkg-publisher';
import type { PublisherWalletResources } from './publisher-wallet-resources.js';

export interface RecoverySigner<T> {
  value: T | undefined;
  address: string;
  alias: boolean;
}

export interface WalletResources<T> {
  get(id: string): T | undefined;
  recover(id: string): RecoverySigner<T>;
}

function signerAddress(id: string) {
  return /^0x[0-9a-f]{40}$/i.test(id) ? id.toLowerCase() : id;
}

function indexWallets<T>(records: ReadonlyMap<string, T>) {
  const aliases = new Map<string, T>();
  for (const [id, record] of records) {
    const address = signerAddress(id);
    if (!aliases.has(address)) aliases.set(address, record);
  }
  return function select<R>(project: (record: T) => R): WalletResources<R> {
    return {
      get(id) {
        const exact = records.get(id);
        return exact === undefined ? undefined : project(exact);
      },
      recover(id) {
        const address = signerAddress(id);
        const exact = records.get(id);
        const record = exact ?? aliases.get(address);
        return { address, alias: exact === undefined, value: record === undefined ? undefined : project(record) };
      },
    };
  };
}

/** Claims use exact IDs. Recovery may use the first configured EVM spelling after an exact miss. */
export function configuredWallets<P>(wallets: PublisherWalletResources<P>['wallets']) {
  const records = new Map(wallets.map(wallet => [wallet.address, wallet]));
  const select = indexWallets(records);
  return {
    ids: [...records.keys()],
    publishers: select(wallet => wallet.publisher),
    chainAdapters: select(wallet => wallet.chain),
  };
}

export function walletResources<T>(input: ReadonlyMap<string, T> | WalletResources<T>): WalletResources<T> {
  return 'recover' in input ? input : indexWallets(input)(record => record);
}

function parseSeal(id: string) {
  try {
    const value = BigInt(id);
    return value > 0n ? value : undefined;
  } catch { return undefined; }
}

type RecordedIdentity = { sealChainId?: string; sealKav10Address?: string };

/** Validate aliases and reconcile journal and lookup identity before any read or repair.
 * A chain-only record validates endpoints but keeps legacy storage selection. */
export function resolveRecoveryWallet<T>(wallets: WalletResources<T>, id: string, binding?: RecoveryBinding, recorded?: RecordedIdentity) {
  const signer = wallets.recover(id);
  if (signer.value === undefined) return { status: 'unavailable', reason: 'wallet-adapter-missing' } as const;
  const target = bindRecovery(signer, binding, recorded);
  if (!target) return { status: 'blocked' } as const;
  return { status: 'selected', ...target } as const;
}

function bindRecovery<T>(signer: RecoverySigner<T>, binding?: RecoveryBinding, recorded?: RecordedIdentity) {
  const { value, address, alias } = signer;
  if (value === undefined) return;
  const queued = binding?.kind === 'sealed' ? binding : undefined;
  const seal = queued?.sealChainId ?? recorded?.sealChainId;
  const lifecycle = queued?.sealKav10Address ?? recorded?.sealKav10Address;
  if (seal === undefined) return (alias && binding?.kind !== 'capability') || lifecycle !== undefined ? undefined
    : { value, address, expectedChainId: undefined, identity: {} };
  const expectedChainId = parseSeal(seal);
  if (expectedChainId === undefined || (recorded?.sealChainId !== undefined
    && parseSeal(recorded.sealChainId) !== expectedChainId)) return;
  if (lifecycle !== undefined && (!isAddress(lifecycle) || lifecycle === ZeroAddress
    || (recorded?.sealKav10Address !== undefined
      && lifecycle.toLowerCase() !== recorded.sealKav10Address.toLowerCase()))) return;
  return { value, address, expectedChainId, identity: { sealChainId: seal,
    ...(lifecycle === undefined ? {} : { sealKav10Address: lifecycle }) } };
}
