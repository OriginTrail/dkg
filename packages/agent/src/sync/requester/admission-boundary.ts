/** Physical work state, separate from progress and diagnostic accounting. */
export type DurableSyncAdmissionOutcome =
  | 'not-started'
  | 'work-started'
  | 'local-admission-deferred';

/** Owns the one-way boundary from waiting for capacity to admitted work. */
export class DurableSyncAdmissionBoundary {
  private outcome: DurableSyncAdmissionOutcome = 'not-started';

  constructor(private readonly onWorkStarted?: () => void) {}

  readonly startWork = (): void => {
    if (this.outcome === 'work-started') return;
    this.outcome = 'work-started';
    this.onWorkStarted?.();
  };

  defer(): void {
    if (this.outcome !== 'work-started') this.outcome = 'local-admission-deferred';
  }

  snapshot(): DurableSyncAdmissionOutcome {
    return this.outcome;
  }
}

/** The boundary for a caller that wants to hear when its work starts. Without a listener there is none, so equal operations can still share one run. */
export function callerAdmissionBoundary(onWorkStarted: (() => void) | undefined): DurableSyncAdmissionBoundary | undefined {
  return onWorkStarted && new DurableSyncAdmissionBoundary(onWorkStarted);
}
