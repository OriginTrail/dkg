import { usePinnedOwnerActionSubmitter } from './ownerActions.js';
import { useWalletTxProgress } from './useWalletTxProgress.js';
import { detailActions, detailDeviceFlow, describeDetailWalletError, type DetailDeviceAction } from './detailWalletTx.js';
import type { PcaOwnerAccess } from './ownerAccess.js';

export function useDetailSigner<K extends DetailDeviceAction>(
  access: PcaOwnerAccess, action: K,
) {
  const deviceProgress = useWalletTxProgress<DetailDeviceAction>({
    labels: {
      idle: 'Confirm on your device',
      approveActive: 'Confirm on your device (1 of 2): approve TRAC',
      approveReady: 'Allowance ready — continue to the owner action',
      actionActive: () => detailActions[action].prompt,
      submitted: 'Waiting for on-chain confirmation',
      confirmed: 'Transaction confirmed on-chain',
      failed: 'Wallet transaction failed',
    },
    flow: () => detailDeviceFlow(action),
    describeActionError: err => describeDetailWalletError(err, action),
  });
  const owner = usePinnedOwnerActionSubmitter({
    // Item 3 (#1375) — resolve the owner submitter ONCE from `access` for THIS account. daemon
    // pins (server-side); a wallet-owned account re-verifies ownership per write (T1). Wallet
    // device progress flows through onWalletProgress; the submitter liveness stays per-prompt.
    access,
    onWalletProgress: access.mode === 'wallet' ? deviceProgress.onProgress : undefined,
  });
  function withProgress<T>(send: (id: string, value: string) => T) {
    return (id: string, value: string) => {
      if (access.mode === 'wallet') deviceProgress.begin(action);
      else deviceProgress.reset();
      return send(id, value);
    };
  }
  const writes = {
    topUp: withProgress(owner.topUp),
    deregisterAgent: withProgress(owner.deregisterAgent),
    setPrimaryNode: withProgress(owner.setPrimaryNode),
  };
  return { submit: writes[detailActions[action].method], deviceProgress, reset: deviceProgress.reset };
}
