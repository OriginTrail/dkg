import type { VmReconcileSource } from '../vm-reconcile-service.js';

type VmReconcileHold = 'ready' | 'live-blocked';

export interface VmReconcileDispatchWork<T> {
  key: string;
  source: VmReconcileSource;
  automatic: boolean;
  periodicRequested: boolean;
  liveRequested: boolean;
  sequence: number;
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

export interface VmReconcileDispatchState<T> {
  hold: VmReconcileHold;
  liveOwed?: boolean;
  /** Increments whenever a binding change supplies fresh live-retry evidence. */
  releaseGeneration: number;
  active?: VmReconcileDispatchWork<T>;
  pending?: VmReconcileDispatchWork<T>;
  trailing?: VmReconcileDispatchWork<T>;
}

export type VmReconcileAdmission<T> =
  | { kind: 'admitted' | 'coalesced'; completion: Promise<T> }
  | { kind: 'full' | 'closed' };
