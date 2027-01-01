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
import { ActionFeedback } from './ActionFeedback.js';
import { positiveNodeId } from '../../pca/positiveNodeId.js';

export function PrimaryNodeSection({ accountId, current, submit, access, ownerTitle, deviceProgress, refresh, explorer }: {
  accountId: string;
  current?: string;
  submit: OwnerActionSubmitter['setPrimaryNode'];
  access: PcaOwnerAccess;
  ownerTitle?: string;
  deviceProgress: WalletTxProgress<DetailDeviceAction>;
  refresh: () => void;
  explorer: string | null;
}) {
  const [node, setNode] = useState('');
  const [state, setState] = usePcaAction();
  const valid = /^[1-9]\d*$/.test(node) && positiveNodeId(node).ok;
  const [pending, setPending] = useState<{ node: string; txHash: string; checked: boolean }>();
  useEffect(() => {
    if (!pending || current !== pending.node) return;
    deviceProgress.reset();
    setState(IDLE);
    setPending(undefined);
    setNode(value => value === pending.node ? '' : value);
  }, [current, pending, setState, deviceProgress]);
  const disabled = state.busy || !access.writesEnabled || (!!pending && !pending.checked);
  const change = async () => {
    if (disabled || !valid || current === node) return;
    if (access.mode === 'wallet') deviceProgress.begin('primary');
    else deviceProgress.reset();
    setPending(undefined);
    setState({ busy: true, result: null, error: null });
    try {
      const result = await submit(accountId, node);
      setNode('');
      setState({ busy: false, error: null, result: {
        message: `Primary node changed to #${result.primaryNode}.`, txHash: result.txHash,
      } });
      refresh();
    } catch (err) {
      if (err instanceof WalletReceiptWaitError && err.txHash) {
        // Stop the failure banner. The receipt is unknown until the account is checked.
        deviceProgress.reset();
        setPending({ node, txHash: err.txHash, checked: false });
        setState(IDLE);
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
      <ActionFeedback state={pending ? { ...IDLE, warning: {
        txHash: pending.txHash,
        message: 'The primary node change was submitted and may still confirm. Check the account before submitting another change.',
      } } : state} explorer={explorer} onRecheck={refresh} />
      {pending && current !== pending.node && (
        <label>
          <input type="checkbox" checked={pending.checked} onChange={event => setPending({ ...pending, checked: event.target.checked })} />
          I checked the transaction and confirmed it failed or was dropped.
        </label>
      )}
    </section>
  );
}
