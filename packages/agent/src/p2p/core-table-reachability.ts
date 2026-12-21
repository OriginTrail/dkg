/**
 * Bounded dials to sharding-table Cores a publisher is not connected to.
 * Each dial goes through the normal explicit-connect path (resolver, then
 * network admission). A round waits for the dials of members that have not
 * failed lately, at most {@link CORE_TABLE_DIAL_PHASE_MS} in all. Members that
 * failed lately go last: they are retried in the background, at most once per
 * {@link CORE_TABLE_BACKGROUND_RETRY_MS}, so one Core that stays down does not
 * slow every round, and none is ever dropped. Every member left unreached
 * gets one reason.
 */

export type CoreTableUnreachableReason =
  | 'unresolved'
  | 'dial-failed'
  | 'not-admitted'
  | 'quarantined'
  | 'no-ack-protocol'
  | 'not-allowlisted';

export interface CoreTableDialTarget {
  readonly peerId: string;
  /** Position by stake, strongest first. */
  readonly stakeRank: number;
}

export interface CoreTableReachabilityPorts {
  isConnected(peerId: string): boolean;
  /** Same-network admission refused this peer. */
  isQuarantined(peerId: string): boolean;
  /** Resolve, dial and admit one peer within `timeoutMs`; throws on failure. */
  connect(peerId: string, timeoutMs: number): Promise<void>;
  now?(): number;
}

export interface CoreTableReachResult {
  /** Peers this call connected. */
  readonly dialed: ReadonlySet<string>;
  readonly unreachable: ReadonlyMap<string, CoreTableUnreachableReason>;
}

export const CORE_TABLE_DIAL_CONCURRENCY = 8;
export const CORE_TABLE_DIAL_TIMEOUT_MS = 8_000;
export const CORE_TABLE_DIAL_PHASE_MS = 20_000;
/** A failure this recent moves a peer to the background retries. */
export const CORE_TABLE_DIAL_FAILURE_MEMORY_MS = 5 * 60_000;
export const CORE_TABLE_BACKGROUND_RETRY_MS = 60_000;
const MAX_REMEMBERED_FAILURES = 1024;

interface DialFailure {
  readonly at: number;
  readonly reason: CoreTableUnreachableReason;
}

function codeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

class DialTimeoutError extends Error {
  readonly code = 'CONNECT_TIMEOUT';
}

export class CoreTableReachability {
  private readonly failures = new Map<string, DialFailure>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly ports: CoreTableReachabilityPorts) {}

  private now(): number { return this.ports.now?.() ?? Date.now(); }

  private recentFailure(peerId: string): DialFailure | undefined {
    const failure = this.failures.get(peerId);
    return failure && this.now() - failure.at < CORE_TABLE_DIAL_FAILURE_MEMORY_MS ? failure : undefined;
  }

  async reach(
    targets: readonly CoreTableDialTarget[],
    options: { budgetMs?: number; signal?: AbortSignal } = {},
  ): Promise<CoreTableReachResult> {
    options.signal?.throwIfAborted();
    const deadline = this.now() + (options.budgetMs ?? CORE_TABLE_DIAL_PHASE_MS);
    const dialed = new Set<string>();
    const unreachable = new Map<string, CoreTableUnreachableReason>();
    const queue: CoreTableDialTarget[] = [];
    const retries: string[] = [];
    const seen = new Set<string>();
    for (const target of targets) {
      if (seen.has(target.peerId) || this.ports.isConnected(target.peerId)) continue;
      seen.add(target.peerId);
      const failure = this.recentFailure(target.peerId);
      if (this.ports.isQuarantined(target.peerId)) {
        unreachable.set(target.peerId, 'quarantined');
      } else if (failure) {
        unreachable.set(target.peerId, failure.reason);
        if (this.now() - failure.at >= CORE_TABLE_BACKGROUND_RETRY_MS) retries.push(target.peerId);
      } else {
        queue.push(target);
      }
    }
    queue.sort((a, b) => a.stakeRank - b.stakeRank);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < queue.length) {
        options.signal?.throwIfAborted();
        const { peerId } = queue[next++];
        // Other publishers and retries use the same slots. Do not start a
        // ninth dial, or charge a peer for time spent waiting for a slot.
        while (!this.inFlight.has(peerId) && this.inFlight.size >= CORE_TABLE_DIAL_CONCURRENCY) {
          const remaining = deadline - this.now();
          if (remaining <= 0 || !await this.waitForSlot(remaining, options.signal)) break;
        }
        options.signal?.throwIfAborted();
        const remainingMs = deadline - this.now();
        if (remainingMs <= 0 || (!this.inFlight.has(peerId) && this.inFlight.size >= CORE_TABLE_DIAL_CONCURRENCY)) {
          unreachable.set(peerId, 'dial-failed');
          continue;
        }
        const reason = await this.attempt(peerId, Math.min(CORE_TABLE_DIAL_TIMEOUT_MS, remainingMs));
        if (reason) unreachable.set(peerId, reason);
        else dialed.add(peerId);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CORE_TABLE_DIAL_CONCURRENCY, queue.length) }, worker));
    // Fresh routes get first use of the slots. Leave excess retries for
    // later rounds, behind those with the oldest failed attempt.
    if (!options.signal?.aborted && this.now() < deadline) {
      retries.sort((a, b) => (this.failures.get(a)?.at ?? 0) - (this.failures.get(b)?.at ?? 0));
      for (const peer of retries) {
        if (this.inFlight.size >= CORE_TABLE_DIAL_CONCURRENCY) break;
        if (this.recentFailure(peer) && !this.ports.isConnected(peer)) this.retryInBackground(peer);
      }
    }
    return { dialed, unreachable };
  }

  private async waitForSlot(ms: number, signal?: AbortSignal): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let stop!: () => void;
    const expired = new Promise<boolean>((resolve) => {
      stop = () => resolve(false);
      timeout = setTimeout(stop, ms);
      signal?.addEventListener('abort', stop, { once: true });
    });
    try {
      return await Promise.race([expired, Promise.race(this.inFlight.values()).then(() => true, () => true)]);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', stop);
    }
  }

  private retryInBackground(peerId: string): void {
    if (this.inFlight.has(peerId)) return;
    void this.attempt(peerId, CORE_TABLE_DIAL_TIMEOUT_MS);
  }

  /** One dial; resolves with the reason it failed, or undefined once connected. */
  private async attempt(peerId: string, timeoutMs: number): Promise<CoreTableUnreachableReason | undefined> {
    try {
      await this.dialOnce(peerId, timeoutMs);
      this.failures.delete(peerId);
      return undefined;
    } catch (err) {
      const reason = this.reasonFor(peerId, err);
      this.failures.delete(peerId);
      this.failures.set(peerId, { at: this.now(), reason });
      if (this.failures.size > MAX_REMEMBERED_FAILURES) this.failures.delete(this.failures.keys().next().value as string);
      return reason;
    }
  }

  private reasonFor(peerId: string, err: unknown): CoreTableUnreachableReason {
    if (this.ports.isQuarantined(peerId)) return 'quarantined';
    const code = codeOf(err);
    return code === 'NETWORK_ADMISSION_PROBE_FAILED' || code === 'NETWORK_ADMISSION_REJECTED'
      ? 'not-admitted'
      : 'dial-failed';
  }

  /** Concurrent rounds share one dial per peer; each waits at most `timeoutMs`. */
  private dialOnce(peerId: string, timeoutMs: number): Promise<void> {
    let dial = this.inFlight.get(peerId);
    if (!dial) {
      dial = Promise.resolve()
        .then(() => this.ports.connect(peerId, timeoutMs))
        .finally(() => { this.inFlight.delete(peerId); });
      this.inFlight.set(peerId, dial);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DialTimeoutError(`dial to ${peerId.slice(-8)} exceeded ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([dial, timeout]).finally(() => clearTimeout(timer));
  }
}
