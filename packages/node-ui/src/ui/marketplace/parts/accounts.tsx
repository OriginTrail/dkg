// An answer whose account list is not up to date: the node was still looking
// the accounts up, or its last look-up failed. It holds the list read last,
// which may be empty, so the page says that instead of "none", and reads the
// answer again until the list is in.
import React from 'react';
import { useVisibilityPolling } from '../../hooks/useVisibilityPolling.js';
import { copy } from '../copy.generated.js';
import type { Loaded } from '../shared.js';

type AccountList = { accountsPending?: boolean; accountsError?: string };

/** How often an answer is read again while its account list is not up to date. */
const ACCOUNTS_PENDING_RELOAD_MS = 10_000;

/**
 * Reads the answer again on the UI's polling policy until a read brings the list: paused while the tab is hidden, and
 * kept up after a read that failed. A poll that finds a read still running skips its turn, so a newer read never
 * supersedes a slow one before it answers.
 */
export function useAccountsReload({ data, loading, reload }: Loaded<AccountList>): void {
  useVisibilityPolling(() => { if (!loading) reload(); }, data?.accountsPending ? ACCOUNTS_PENDING_RELOAD_MS : 0, { runImmediately: false });
}

/** What the page says while the list is not up to date; nothing once it is. */
export function AccountsPending({ answer }: { answer: AccountList }): React.ReactElement | null {
  if (!answer.accountsPending) return null;
  return answer.accountsError
    ? <div className="mkt-muted mkt-xs" data-copy="treasury.accounts.failed">{copy('treasury.accounts.failed', { error: answer.accountsError })}</div>
    : <div className="mkt-muted mkt-xs" data-copy="treasury.accounts.pending">{copy('treasury.accounts.pending')}</div>;
}
