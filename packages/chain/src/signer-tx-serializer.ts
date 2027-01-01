import { signerWalletKey } from './signer-wallet-key.js';
/** Health of one operational-wallet transaction lane. */
export type SignerTxLaneState = 'idle' | 'busy' | 'stalled';

/** One bounded operator-facing snapshot of a busy transaction lane. */
export interface SignerTxSerializerObservation {
  key: string;
  /** Queued + running operations. */
  depth: number;
  /** Operations queued behind the holder. */
  waiting: number;
  holderLabel: string;
  holdElapsedMs: number;
  /** Time since the holder last completed a meaningful write-stage boundary. */
  progressElapsedMs: number;
  oldestWaiterLabel?: string;
  oldestWaiterMs?: number;
  /** The same canonical verdict consumed by wallet selection. */
  state: SignerTxLaneState;
}

export interface SignerTxSerializerOptions {
  /** Delay before the first observation for a lane. */
  observeAfterMs: number;
  /** Cadence of subsequent observations. */
  observeIntervalMs: number;
  /** No-progress duration after which the canonical lane state becomes stalled. */
  stallAfterMs: number;
  now?: () => number;
  onObserve?: (observation: SignerTxSerializerObservation) => void;
}

interface Waiter {
  label: string;
  queuedAt: number;
}

export class SignerTxLanes {
  readonly #lanes = new Map<string, Lane>();
  #now?: () => number;

  create(options: SignerTxSerializerOptions): SignerTxSerializer {
    // Waiter and holder timestamps must share a clock across adapter handoffs.
    this.#now ??= options.now ?? Date.now;
    return new SignerTxSerializer({ ...options, now: this.#now }, this.#lanes);
  }
}

interface Lane {
  /** Authoritative FIFO tail for this lane. It never rejects. */
  tail: Promise<void>;
  /** Queued + running operations. */
  depth: number;
  holder?: {
    label: string; startedAt: number; lastProgressAt: number;
    policy: SignerTxSerializerOptions; observe: (observation: SignerTxSerializerObservation) => void;
  };
  /** Insertion-ordered, so the first entry is the longest-waiting. */
  waiters: Set<Waiter>;
  observer: LaneObserver;
}

/**
 * Transaction-specific, monitored FIFO serializer.
 *
 * Acquisition intentionally has no timeout. A healthy critical section can
 * contain approval and broadcast work whose own bounds are much longer than a
 * useful acquisition timeout. Reporting the holder, waiter and canonical lane
 * health makes a wedge actionable without allowing abandoned calls to send
 * later after their predecessor eventually settles.
 */
export class SignerTxSerializer {
  private readonly now: () => number;
  private readonly onObserve: (observation: SignerTxSerializerObservation) => void;

  constructor(private readonly options: SignerTxSerializerOptions, private readonly lanes = new Map<string, Lane>()) {
    this.now = options.now ?? Date.now;
    this.onObserve = options.onObserve ?? defaultObserve;
  }

  /**
   * Serialize one named operation on `key`. The label is required so every
   * production diagnostic identifies the operation holding or waiting.
   */
  run<T>(key: string, fn: (markProgress: () => void) => Promise<T>, label: string): Promise<T> {
    const displayKey = key;
    key = signerWalletKey(key);
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { tail: Promise.resolve(), depth: 0, waiters: new Set(), observer: new LaneObserver(this.now) };
      this.lanes.set(key, lane);
    }
    const currentLane = lane;
    currentLane.depth += 1;
    const waiter: Waiter = { label, queuedAt: this.now() };
    currentLane.waiters.add(waiter);

    const execute = async (): Promise<T> => {
      currentLane.waiters.delete(waiter);
      const startedAt = this.now();
      const holder = { label, startedAt, lastProgressAt: startedAt, policy: this.options, observe: this.onObserve };
      currentLane.holder = holder;
      currentLane.observer.start(displayKey, currentLane);
      const markProgress = () => {
        // Ignore a late callback from a holder that has already released the
        // lane; it must never refresh the health of its successor.
        if (currentLane.holder === holder) holder.lastProgressAt = this.now();
      };
      try {
        return await fn(markProgress);
      } finally {
        currentLane.holder = undefined;
        currentLane.depth -= 1;
      }
    };
    // A rejected predecessor must neither skip nor wedge its successor.
    const result = currentLane.tail.then(execute, execute);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    currentLane.tail = tail;
    void tail.then(() => {
      // A call submitted between settlement and this cleanup microtask has
      // replaced `tail`; it owns the lane and must keep its observer alive.
      if (
        currentLane.tail === tail
        && currentLane.depth === 0
        && this.lanes.get(key) === currentLane
      ) {
        currentLane.observer.clear();
        this.lanes.delete(key);
      }
    });
    return result;
  }

  /** True while `key` has an in-flight or queued transaction. */
  isActive(key: string): boolean {
    return this.lanes.has(signerWalletKey(key));
  }

  get activeKeyCount(): number {
    return this.lanes.size;
  }

  /** Queued + running transactions on `key`. */
  depth(key: string): number {
    return this.lanes.get(signerWalletKey(key))?.depth ?? 0;
  }

  /** Canonical health classification consumed by both logs and wallet choice. */
  state(key: string): SignerTxLaneState {
    const lane = this.lanes.get(signerWalletKey(key));
    return classifyLaneState(lane, this.now(), lane?.holder?.policy.stallAfterMs ?? this.options.stallAfterMs);
  }

}

class LaneObserver {
  constructor(private readonly now: () => number) {}
  private timerPolicy?: Pick<SignerTxSerializerOptions, 'observeAfterMs' | 'observeIntervalMs'>;
  private lastObservationAt?: number;
  private firstTimer?: ReturnType<typeof setTimeout>;
  private repeatTimer?: ReturnType<typeof setInterval>;
  start(key: string, lane: Lane): void {
    const policy = lane.holder?.policy;
    if (!policy) return;
    const previous = this.timerPolicy;
    if (previous?.observeAfterMs === policy.observeAfterMs && previous.observeIntervalMs === policy.observeIntervalMs) return;
    this.clear();
    this.timerPolicy = { observeAfterMs: policy.observeAfterMs, observeIntervalMs: policy.observeIntervalMs };
    // A succession of short holders must not restart the oldest waiter's
    // delay. Also respect the new observer's repeat interval across handoff.
    const oldest = lane.waiters.values().next().value as Waiter | undefined;
    const now = this.now();
    const due = oldest === undefined ? now + policy.observeAfterMs : Math.max(
      oldest.queuedAt + policy.observeAfterMs,
      (this.lastObservationAt ?? -Infinity) + policy.observeIntervalMs,
    );
    this.firstTimer = setTimeout(() => {
      this.firstTimer = undefined;
      this.emit(key, lane);
      this.repeatTimer = setInterval(
        () => this.emit(key, lane),
        policy.observeIntervalMs,
      );
      this.repeatTimer.unref?.();
    }, Math.max(0, due - now));
    this.firstTimer.unref?.();
  }

  clear(): void {
    this.timerPolicy = undefined;
    if (this.firstTimer !== undefined) {
      clearTimeout(this.firstTimer);
      this.firstTimer = undefined;
    }
    if (this.repeatTimer !== undefined) {
      clearInterval(this.repeatTimer);
      this.repeatTimer = undefined;
    }
  }

  private emit(key: string, lane: Lane): void {
    const holder = lane.holder;
    if (!holder) return;
    const oldest = lane.waiters.values().next().value as Waiter | undefined;
    const now = this.now();
    const holdElapsedMs = now - holder.startedAt;
    const progressElapsedMs = now - holder.lastProgressAt;
    const oldestWaiterMs = oldest ? now - oldest.queuedAt : undefined;
    // The observer belongs to the lane, whose lifetime can span many short
    // holders. Do not transfer that age to a newly-acquired holder: report only
    // when the CURRENT hold or CURRENT oldest wait is itself interesting.
    if (
      holdElapsedMs < holder.policy.observeAfterMs
      && (oldestWaiterMs ?? 0) < holder.policy.observeAfterMs
    ) return;
    this.lastObservationAt = now;
    holder.observe({
      key,
      depth: lane.depth,
      waiting: lane.waiters.size,
      holderLabel: holder.label,
      holdElapsedMs,
      progressElapsedMs,
      oldestWaiterLabel: oldest?.label,
      oldestWaiterMs,
      state: classifyLaneState(lane, now, holder.policy.stallAfterMs),
    });
  }
}

/** The only lane-health policy used by queries, observations, and routing. */
function classifyLaneState(
  lane: Lane | undefined,
  now: number,
  stallAfterMs: number,
): SignerTxLaneState {
  if (!lane) return 'idle';
  if (!lane.holder) return 'busy';
  return now - lane.holder.lastProgressAt >= stallAfterMs ? 'stalled' : 'busy';
}

function defaultObserve(observation: SignerTxSerializerObservation): void {
  const waiting = observation.waiting > 0
    ? ` ${observation.waiting} operation(s) queued behind it` +
      (observation.oldestWaiterLabel
        ? `, longest ${observation.oldestWaiterLabel} waiting ` +
          `${Math.round((observation.oldestWaiterMs ?? 0) / 1000)}s`
        : '')
    : ' nothing queued behind it';
  console.warn(
    `[chain] tx serializer${observation.state === 'stalled' ? ' STALL' : ''}: ` +
      `${observation.holderLabel} has held the lane for ${observation.key} ` +
      `${Math.round(observation.holdElapsedMs / 1000)}s ` +
      `(last progress ${Math.round(observation.progressElapsedMs / 1000)}s ago);${waiting}.`,
  );
}
