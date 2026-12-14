// The one epoch source of the section: the node's marketplace status
// (`GET /status`), read once for every page and again each minute while a
// page is on show. Every clock and every "from epoch N" reads it here, so two
// pages never disagree about the epoch.
import { useEffect } from 'react';
import { create } from 'zustand';
import { pendingApi } from '../api/pending-client.js';
import type { MarketplaceStatus } from '../api/pending-types.js';
import { useVisibilityPolling } from '../../hooks/useVisibilityPolling.js';

interface StatusState {
  status: MarketplaceStatus | null;
  err: unknown;
  loading: boolean;
  read: () => void;
}

/** How often the status is read again while a page shows it. */
const STATUS_RELOAD_MS = 60_000;

let generation = 0;

export const useStatusStore = create<StatusState>((set, get) => ({
  status: null,
  err: null,
  loading: false,
  read: () => {
    if (get().loading) return;
    const gen = generation;
    set({ loading: true });
    pendingApi.status()
      .then((status) => { if (gen === generation) set({ status, err: null }); })
      .catch((err: unknown) => { if (gen === generation) set({ err }); })
      .finally(() => { if (gen === generation) set({ loading: false }); });
  },
}));

/** Forget the status read, as a new page does (tests). */
export function forgetStatus(): void {
  generation += 1;
  useStatusStore.setState({ status: null, err: null, loading: false });
}

/** The node's marketplace status, read on mount and kept fresh while shown. */
export function useMarketplaceStatus(): { status: MarketplaceStatus | null; err: unknown; reload: () => void } {
  const status = useStatusStore((s) => s.status);
  const err = useStatusStore((s) => s.err);
  const read = useStatusStore((s) => s.read);
  useEffect(() => { read(); }, [read]);
  useVisibilityPolling(read, STATUS_RELOAD_MS, { runImmediately: false });
  return { status, err, reload: read };
}

/** Read the status again now: after a write that may have changed it, such as one the node applies when it restarts. */
export function rereadStatus(): void {
  useStatusStore.getState().read();
}

/** The running epoch's number, once the status is read. */
export function useEpoch(): number | null {
  return useStatusStore((s) => s.status?.epoch ?? null);
}
