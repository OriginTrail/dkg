import React, { useEffect, useState } from 'react';
import { WalletReceiptWaitError, WalletTxStepError } from '../../web3/walletTxError.js';
import { describeDetailWalletError } from '../../pca/detailWalletTx.js';
import { describePcaError } from '../../api.js';
import { Button } from '../../components/ds/Button.js';
import { IDLE, usePcaAction } from '../../pca/pcaAction.js';
import type { OwnerActionSubmitter } from '../../pca/ownerActions.js';
import type { WalletTxProgress } from '../../pca/useWalletTxProgress.js';
import type { DetailDeviceAction } from '../../pca/detailWalletTx.js';
import type { PcaOwnerAccess } from '../../pca/ownerAccess.js';
import { ActionFeedback } from './FundingSection.js';

export function PrimaryNodeSection({ accountId, current, owner, access, ownerTitle, deviceProgress, refresh, explorer }: {
  accountId: string;
  current?: string;
  owner: OwnerActionSubmitter;
  access: PcaOwnerAccess;
  ownerTitle?: string;
  deviceProgress: WalletTxProgress<DetailDeviceAction>;
  refresh: () => void;
  explorer: string | null;
}) {
  const [node, setNode] = useState('');
  const [state, setState] = usePcaAction();
  const valid = /^[1-9]\d{0,21}$/.test(node) && BigInt(node) < (1n << 72n);
  const [checked, setChecked] = useState(false);
  const [pendingNode, setPendingNode] = useState<string>();
  useEffect(() => {
    if (!state.warning || !pendingNode || current !== pendingNode) return;
    deviceProgress.reset();
    setState(IDLE);
    setPendingNode(undefined);
    setChecked(false);
    setNode(value => value === pendingNode ? '' : value);
  }, [current, pendingNode, state.warning, setState, deviceProgress]);
  const disabled = state.busy || !access.writesEnabled || (!!state.warning && !checked);
  const change = async () => {
    if (disabled || !valid || current === node) return;
    if (access.mode === 'wallet') deviceProgress.begin('primary');
    else deviceProgress.reset();
    setChecked(false);
    setPendingNode(undefined);
    setState({ busy: true, result: null, error: null });
    try {
      const result = await owner.setPrimaryNode(accountId, node);
      setNode('');
      setState({ busy: false, error: null, result: {
        message: `Primary node changed to #${result.primaryNode}.`, txHash: result.txHash,
      } });
      refresh();
    } catch (err) {
      if (err instanceof WalletReceiptWaitError && err.txHash) {
        setPendingNode(node);
        setState({ busy: false, result: null, error: null, warning: {
          txHash: err.txHash,
          message: 'The primary node change was submitted and may still confirm. Check the account before submitting another change.',
        } });
        return;
      }
      setState({ busy: false, result: null, error: err instanceof WalletTxStepError
        ? describeDetailWalletError(err, 'primary') : describePcaError(err, { accountId })?.message
        ?? 'Couldn’t confirm the change. Check the current node before trying again.' });
    }
  };
  return (
    <section className="v10-pca-detail-section">
      <h3 className="v10-pca-detail-section-title">Change primary node</h3>
      <p>Enter the ID of a staked Core Node to receive future publishing rewards. You can change it once per epoch.</p>
      <input className="ds-input" aria-label="New primary node ID" inputMode="numeric"
        value={node} disabled={disabled} onChange={e => setNode(e.target.value.trim())} />
      <Button onClick={change} disabled={disabled || !valid || current === node}
        title={ownerTitle} data-testid="pca-primary-btn">{state.busy ? 'Changing…' : 'Change primary node'}</Button>
      <ActionFeedback state={state} explorer={explorer} onRecheck={refresh} />
      {state.warning && current !== pendingNode && (
        <label>
          <input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />
          I checked the transaction and confirmed it failed or was dropped.
        </label>
      )}
    </section>
  );
}
