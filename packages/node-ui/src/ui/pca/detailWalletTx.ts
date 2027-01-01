import { describeWalletTxError } from '../web3/walletTxError.js';
import type { WalletTxFlow } from './useWalletTxProgress.js';

export const detailActions = {
  primary: {
    method: 'setPrimaryNode', prompt: 'Confirm the primary node change on your device',
    flow: { requiresApproval: false, actionLabel: 'Sign primary node change' },
    rejected: 'You rejected the primary node change in your wallet.',
  },
  topup: {
    method: 'topUp', prompt: 'Confirm on your device (2 of 2): top up',
    flow: { requiresApproval: true, actionLabel: 'Sign top-up' },
    rejected: undefined,
  },
  remove: {
    method: 'deregisterAgent', prompt: 'Confirm on your device: remove wallet',
    flow: { requiresApproval: false, actionLabel: 'Sign remove wallet' },
    rejected: 'You rejected the remove-wallet transaction. No wallet was removed.',
  },
} as const;

export type DetailDeviceAction = keyof typeof detailActions;

export function detailDeviceFlow(action: DetailDeviceAction): WalletTxFlow {
  return detailActions[action].flow;
}

export function describeDetailWalletError(err: unknown, action: DetailDeviceAction): string {
  const info = describeWalletTxError(err, 'action');
  if (action === 'primary' && info.revertName === 'PrimaryNodeChangeRateLimited') {
    return 'The primary node already changed this epoch. Try again next epoch.';
  }
  if (info.kind === 'rejected') return detailActions[action].rejected ?? info.message;
  return info.message;
}
