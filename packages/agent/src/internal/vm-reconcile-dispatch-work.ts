import type { VmReconcileAbsentTargetBackoff } from './vm-reconcile-absent-target-backoff.js';
import { ContextGraphNameAbsentError, type VmReconcileSource } from '../vm-reconcile-service.js';

export class VmDispatchSources {
  private readonly requested = new Set<VmReconcileSource>();
  constructor(source: VmReconcileSource) { this.add(source); }
  add(source: VmReconcileSource): void { this.requested.add(source); }
  get live(): boolean { return this.requested.has('live'); }
  get periodic(): boolean { return this.requested.has('periodic'); }
  get automatic(): boolean { return this.live || this.periodic; }
  get priority(): VmReconcileSource {
    return this.requested.has('manual') ? 'manual' : this.live ? 'live' : 'periodic';
  }
}

export interface VmReconcileDispatchWork<T> {
  key: string;
  sources: VmDispatchSources;
  sequence: number;
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

type LiveIntent =
  | { kind: 'event'; revision: number }
  | { kind: 'discovery'; revision: number; block?: number };

/** Per-graph retry policy. An active pass may resolve only the revision it claimed. */
export class VmLiveRetry {
  private revision = 0;
  private released = 0;
  private intent?: LiveIntent;
  private held = false;

  constructor(private readonly key: string, private readonly retain?: (key: string) => boolean,
    private readonly absent?: VmReconcileAbsentTargetBackoff) {}

  private failure(error: unknown, claimed?: LiveIntent): 'covered-miss' | 'retain' | 'release' {
    if (this.absent && error instanceof ContextGraphNameAbsentError) {
      this.absent.noteAbsent(this.key);
      if (claimed?.kind === 'discovery' && (claimed.block === undefined ||
        (error.throughBlock !== undefined && error.throughBlock >= claimed.block))) return 'covered-miss';
    }
    return this.retain?.(this.key) ? 'retain' : 'release';
  }

  get blocked(): boolean { return this.held; }
  get pending(): boolean { return this.intent !== undefined; }
  get needed(): boolean { return this.pending || this.held; }
  forget(): void { this.intent = undefined; }
  resume(): void { this.held = false; }
  rebind(): void { this.released++; this.resume(); }

  observe(discovery?: { block?: number }): void {
    if (discovery && (this.intent?.kind === 'event' || (!this.intent && this.held))) return;
    this.intent = discovery
      ? { kind: 'discovery', revision: ++this.revision, block: discovery.block }
      : { kind: 'event', revision: ++this.revision };
  }

  claim(sources: VmDispatchSources) {
    if (sources.periodic) this.resume();
    if (sources.live && !this.intent) this.observe();
    const claimed = this.intent;
    const released = this.released;
    const owns = () => claimed && this.intent?.revision === claimed.revision;
    return {
      complete: (unfinished: boolean) => {
        this.resume();
        if (owns()) this.forget();
        // A fresh manual or sweep pass can itself create a live obligation.
        if (unfinished && !this.intent) this.observe();
      },
      fail: (error: unknown) => {
        const outcome = this.failure(error, claimed);
        if (owns() && outcome !== 'retain') this.forget();
        if (outcome === 'covered-miss') this.resume();
        else if (sources.automatic && released === this.released) this.held = true;
      },
    };
  }
}

export interface VmReconcileDispatchState<T> {
  readonly retry: VmLiveRetry;
  active?: VmReconcileDispatchWork<T>;
  pending?: VmReconcileDispatchWork<T>;
  trailing?: VmReconcileDispatchWork<T>;
}

export type VmReconcileAdmission<T> =
  | { kind: 'admitted' | 'coalesced'; completion: Promise<T> }
  | { kind: 'full' | 'closed' };
