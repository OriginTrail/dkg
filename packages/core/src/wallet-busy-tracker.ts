/** Whether at least one configured wallet was free at an instant. */
export type WalletAvailability = 'free' | 'busy' | 'unknown';

interface WalletState {
  /** Earliest instant from which this wallet's whole history is known. */
  knownSince?: number;
  open?: { start: number; expiresAt?: number };
  closed: Array<{ start: number; end: number }>;
  revision: number;
  pendingWrites: number;
}

/**
 * Busy intervals of the publisher wallets, built from wallet-lock writes and deletes.
 *
 * It answers one question for the usage line: when a job became ready, did at least one of
 * the configured wallets hold no wallet lock? That is the "worker-free" condition of the
 * publisher pick-up metric (OT-RFC-73 §8.4, D-16): each wallet runs one publisher worker, so a
 * free wallet means a worker was available to claim the job.
 *
 * An instant before the tracker first saw a wallet is `unknown` for that wallet: the process
 * may have started with the lock already held. A closed interval is kept only up to
 * `maxClosedPerWallet` per wallet; an instant older than the oldest one kept is unknown too.
 * Times are wall-clock milliseconds.
 */
export class WalletBusyTracker {
  private configured: string[] = [];
  private readonly wallets = new Map<string, WalletState>();

  private stateFor(walletId: string): WalletState {
    let state = this.wallets.get(walletId);
    if (!state) {
      state = { closed: [], revision: 0, pendingWrites: 0 };
      this.wallets.set(walletId, state);
    }
    return state;
  }

  /** Ignore reads overlapping a possibly committed ownership write, including its error completion. */
  beginOwnershipWrite(walletId: string, atMs: number, leaseExpiresAtMs?: number): () => void {
    const state = this.stateFor(walletId);
    this.openInterval(state, atMs, leaseExpiresAtMs);
    state.pendingWrites++;
    let completed = false;
    return () => {
      if (completed) return;
      completed = true;
      state.pendingWrites--;
      state.revision++;
    };
  }

  constructor(private readonly maxClosedPerWallet = 1024) {}

  /** The wallets that run publisher workers. An empty set makes every instant `unknown`. */
  setConfigured(walletIds: readonly string[]): void {
    this.configured = [...new Set(walletIds)];
  }

  get configuredCount(): number {
    return this.configured.length;
  }

  /** Lease-bound locks end at expiry; an omitted expiry keeps proof-bound ownership busy. */
  markBusy(walletId: string, atMs: number, leaseExpiresAtMs?: number): void {
    this.openInterval(this.stateFor(walletId), atMs, leaseExpiresAtMs);
  }

  private openInterval(state: WalletState, atMs: number, leaseExpiresAtMs?: number): void {
    state.revision++;
    state.knownSince ??= atMs;
    if (state.open?.expiresAt !== undefined && state.open.expiresAt <= atMs) this.closeInterval(state, atMs);
    const start = state.open?.start ?? atMs;
    const expiresAt = Number.isFinite(leaseExpiresAtMs) ? Math.max(start, leaseExpiresAtMs!) : undefined;
    state.open = { start, expiresAt };
  }

  /** The wallet's lock was deleted. */
  markFree(walletId: string, atMs: number): void {
    this.closeInterval(this.stateFor(walletId), atMs);
  }

  private closeInterval(state: WalletState, atMs: number): void {
    state.revision++;
    state.knownSince ??= atMs;
    const { open, closed: intervals } = state;
    if (open === undefined) return;
    const { start } = open;
    delete state.open;
    intervals.push({ start, end: Math.max(start, Math.min(atMs, open.expiresAt ?? atMs)) });
    while (intervals.length > this.maxClosedPerWallet) {
      // History before the oldest interval kept is gone, so the wallet is unknown before it ends.
      const evicted = intervals.shift()!;
      state.knownSince = Math.max(state.knownSince, evicted.end);
    }
  }

  /**
   * The state a read of the wallet's lock found: a usable lock means busy, anything else
   * (no lock, or one that expired) means free. This seeds a wallet after a restart.
   */
  beginObservation(walletId: string): (usable: boolean, atMs: number, leaseExpiresAtMs?: number) => void {
    const state = this.stateFor(walletId);
    const revision = state.revision;
    return (usable, atMs, leaseExpiresAtMs) => {
      if (revision !== state.revision || state.pendingWrites > 0) return;
      // An already-expired lock cannot establish history before the observation.
      state.knownSince ??= atMs;
      if (usable) this.openInterval(state, atMs, leaseExpiresAtMs);
      else this.closeInterval(state, Number.isFinite(leaseExpiresAtMs) ? Math.min(atMs, leaseExpiresAtMs!) : atMs);
    };
  }

  /**
   * Busy means the lock was held strictly inside the interval, so the lock the claiming worker
   * wrote at the instant the job became ready does not count against that job.
   */
  private busyAt(state: WalletState, atMs: number): boolean {
    const open = state.open;
    if (open && open.start < atMs && (open.expiresAt === undefined || atMs < open.expiresAt)) return true;
    return state.closed.some((interval) => interval.start < atMs && atMs < interval.end);
  }

  /** `free` if any known wallet held no lock at the instant, `busy` if every wallet was known and held one. */
  classify(atMs: number): WalletAvailability {
    if (this.configured.length === 0) return 'unknown';
    let allKnown = true;
    for (const walletId of this.configured) {
      const state = this.wallets.get(walletId);
      if (state?.knownSince === undefined || state.knownSince > atMs) {
        allKnown = false;
        continue;
      }
      if (!this.busyAt(state, atMs)) return 'free';
    }
    return allKnown ? 'busy' : 'unknown';
  }
}
