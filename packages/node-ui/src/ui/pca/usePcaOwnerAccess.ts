// The sync display FACE of the PCA owner-access model (#1375). Kept in its own file so the
// classifier (`./ownerAccess.ts`) stays PURE — no React / wallet-store dependency. It reads the
// connected wallet + wrong-network from the wallet store and runs the pure core against
// already-loaded owner/primaryWallet props. Use in render paths (detail view, overview, cards).
//
// The async, deliberately re-fetching face stays in
// `ownerActions.resolveOwnerActionSubmitterForAccount` — do NOT force it onto React state.
import { isWrongNetwork, useWalletStore } from '../stores/wallet.js';
import { resolveOwnerWritePlan, type PcaOwnerAccessInput } from './ownerAccess.js';

type OwnerRead = Pick<PcaOwnerAccessInput, 'owner' | 'walletRead'>;

export function usePcaOwnerWritePlan(input: OwnerRead) {
  const connectedWallet = useWalletStore((s) => s.address);
  const walletWrongNetwork = useWalletStore((s) => isWrongNetwork(s));
  return resolveOwnerWritePlan({ ...input, connectedWallet, walletWrongNetwork });
}

export function usePcaOwnerAccess(input: OwnerRead) {
  return usePcaOwnerWritePlan(input).access;
}
