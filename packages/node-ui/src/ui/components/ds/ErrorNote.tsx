// An error in a page, card or form: a danger note that says what failed, and Retry below
// it, outside the message (DESIGN.md, Feedback states).
import React from 'react';
import { Note } from './Note.js';
import { RetryButton } from './RetryButton.js';

export function ErrorNote({ children, onRetry, retryTestId, ...rest }: {
  /** What failed, in plain words, and anything that helps. */
  children: React.ReactNode;
  /** Trying again may work: shows Retry. */
  onRetry?: () => void;
  retryTestId?: string;
} & { [data: `data-${string}`]: string | undefined }): React.ReactElement {
  return (
    <div className="ds-error-note" {...rest}>
      <Note tone="danger" stack role="alert">{children}</Note>
      {onRetry && <div className="ds-retry-row"><RetryButton onClick={onRetry} data-testid={retryTestId} /></div>}
    </div>
  );
}
