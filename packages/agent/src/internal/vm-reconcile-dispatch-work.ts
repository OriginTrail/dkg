import type { VmReconcileSource } from '../vm-reconcile-service.js';

type VmReconcileHold = 'ready' | 'live-blocked';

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

export interface VmReconcileDispatchState<T> {
  hold: VmReconcileHold;
  liveOwed?: boolean;
  discovery?: { block?: number };
  /** Increments whenever a binding change supplies fresh live-retry evidence. */
  releaseGeneration: number;
  active?: VmReconcileDispatchWork<T>;
  pending?: VmReconcileDispatchWork<T>;
  trailing?: VmReconcileDispatchWork<T>;
}

export type VmReconcileAdmission<T> =
  | { kind: 'admitted' | 'coalesced'; completion: Promise<T> }
  | { kind: 'full' | 'closed' };
