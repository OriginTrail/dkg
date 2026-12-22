import type { VmLiveRetry } from './vm-live-retry.js';
import type { VmReconcileSource } from '../vm-reconcile-service.js';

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
  readonly retry: VmLiveRetry;
  active?: VmReconcileDispatchWork<T>;
  pending?: VmReconcileDispatchWork<T>;
  trailing?: VmReconcileDispatchWork<T>;
}

export type VmReconcileAdmission<T> =
  | { kind: 'admitted' | 'coalesced'; completion: Promise<T> }
  | { kind: 'full' | 'closed' };
