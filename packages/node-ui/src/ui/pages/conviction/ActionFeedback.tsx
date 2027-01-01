import React from 'react';
import type { ActionState } from '../../pca/pcaAction.js';
import { ExternalMark } from '../../components/ds/ExternalMark.js';

export function ActionFeedback({
  state,
  explorer,
  onRecheck,
}: {
  state: ActionState;
  explorer: string | null;
  onRecheck?: () => void;
}) {
  if (state.warning) {
    // W2 — ambiguous broadcast: role=alert, tx + recheck, NOT a benign "try again".
    const txUrl = explorer && state.warning.txHash ? `${explorer}/tx/${state.warning.txHash}` : undefined;
    return (
      <p className="v10-pca-create-warn ds-card-nested" data-testid="pca-action-warning" role="alert">
        {state.warning.message}{' '}
        {state.warning.txHash &&
          (txUrl ? (
            <a href={txUrl} target="_blank" rel="noreferrer">{state.warning.txHash} <ExternalMark /></a>
          ) : (
            <code>{state.warning.txHash}</code>
          ))}{' '}
        {onRecheck && (
          <button type="button" className="v10-pca-card-btn ds-btn" onClick={onRecheck}>Recheck</button>
        )}
      </p>
    );
  }
  if (state.error) return <p className="v10-modal-error ds-card-nested" role="alert">{state.error}</p>;
  if (!state.result) return null;
  const txUrl = explorer && state.result.txHash ? `${explorer}/tx/${state.result.txHash}` : undefined;
  return (
    <p className="v10-pca-detail-result" data-testid="pca-action-result" role="status">
      {state.result.message}{' '}
      {txUrl && <a href={txUrl} target="_blank" rel="noreferrer">tx <ExternalMark /></a>}{' '}
      Still pending? You can close this and verify here.
    </p>
  );
}
