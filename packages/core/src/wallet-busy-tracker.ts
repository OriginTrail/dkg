/** Whether at least one configured wallet was free at an instant. */
export type WalletAvailability = 'free' | 'busy' | 'unknown';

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
  /** Earliest instant from which this wallet's whole history is known. */
  private readonly knownSince = new Map<string, number>();
  private readonly open = new Map<string, { start: number; expiresAt?: number }>();
  private readonly revisions = new Map<string, number>();
  private readonly ownershipWrites = new Map<string, number>();

  private observationVersion(walletId: string): number { return this.revisions.get(walletId) ?? 0; }
  private advance(walletId: string): void { this.revisions.set(walletId, this.observationVersion(walletId) + 1); }

  /** Ignore reads overlapping a possibly committed ownership write, including its error completion. */
  beginOwnershipWrite(walletId: string, atMs: number, leaseExpiresAtMs?: number): () => void {
    this.markBusy(walletId, atMs, leaseExpiresAtMs);
    this.ownershipWrites.set(walletId, (this.ownershipWrites.get(walletId) ?? 0) + 1);
    let completed = false;
    return () => {
      if (completed) return;
      completed = true;
      const remaining = (this.ownershipWrites.get(walletId) ?? 1) - 1;
      if (remaining) this.ownershipWrites.set(walletId, remaining); else this.ownershipWrites.delete(walletId);
      this.advance(walletId);
    };
  }

  private readonly closed = new Map<string, Array<{ start: number; end: number }>>();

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
    this.advance(walletId);
    if (!this.knownSince.has(walletId)) this.knownSince.set(walletId, atMs);
    const previous = this.open.get(walletId);
    if (previous?.expiresAt !== undefined && previous.expiresAt <= atMs) this.markFree(walletId, atMs);
    const start = this.open.get(walletId)?.start ?? atMs;
    const expiresAt = Number.isFinite(leaseExpiresAtMs) ? Math.max(start, leaseExpiresAtMs!) : undefined;
    this.open.set(walletId, { start, expiresAt });
  }

  /** The wallet's lock was deleted. */
  markFree(walletId: string, atMs: number): void {
    this.advance(walletId);
    if (!this.knownSince.has(walletId)) this.knownSince.set(walletId, atMs);
    const open = this.open.get(walletId);
    if (open === undefined) return;
    const { start } = open;
    this.open.delete(walletId);
    const intervals = this.closed.get(walletId) ?? [];
    intervals.push({ start, end: Math.max(start, Math.min(atMs, open.expiresAt ?? atMs)) });
    while (intervals.length > this.maxClosedPerWallet) {
      // History before the oldest interval kept is gone, so the wallet is unknown before it ends.
      const evicted = intervals.shift()!;
      this.knownSince.set(walletId, Math.max(this.knownSince.get(walletId) ?? 0, evicted.end));
    }
    this.closed.set(walletId, intervals);
  }

  /**
   * The state a read of the wallet's lock found: a usable lock means busy, anything else
   * (no lock, or one that expired) means free. This seeds a wallet after a restart.
   */
  beginObservation(walletId: string): (usable: boolean, atMs: number, leaseExpiresAtMs?: number) => void {
    const version = this.observationVersion(walletId);
    return (usable, atMs, leaseExpiresAtMs) => this.observe(walletId, usable, atMs, leaseExpiresAtMs, version);
  }

  private observe(walletId: string, usable: boolean, atMs: number, leaseExpiresAtMs: number | undefined, version: number): void {
    if (version !== this.observationVersion(walletId) || this.ownershipWrites.has(walletId)) return;
    if (!this.knownSince.has(walletId)) this.knownSince.set(walletId, atMs);
    if (!usable) {
      this.markFree(walletId, Number.isFinite(leaseExpiresAtMs) ? Math.min(atMs, leaseExpiresAtMs!) : atMs);
    } else {
      this.markBusy(walletId, atMs, leaseExpiresAtMs);
    }
  }

  /**
   * Busy means the lock was held strictly inside the interval, so the lock the claiming worker
   * wrote at the instant the job became ready does not count against that job.
   */
  private busyAt(walletId: string, atMs: number): boolean {
    const open = this.open.get(walletId);
    if (open && open.start < atMs && (open.expiresAt === undefined || atMs < open.expiresAt)) return true;
    return (this.closed.get(walletId) ?? []).some((interval) => interval.start < atMs && atMs < interval.end);
  }

  /** `free` if any known wallet held no lock at the instant, `busy` if every wallet was known and held one. */
  classify(atMs: number): WalletAvailability {
    if (this.configured.length === 0) return 'unknown';
    let allKnown = true;
    for (const walletId of this.configured) {
      const since = this.knownSince.get(walletId);
      if (since === undefined || since > atMs) {
        allKnown = false;
        continue;
      }
      if (!this.busyAt(walletId, atMs)) return 'free';
    }
    return allKnown ? 'busy' : 'unknown';
  }
}
