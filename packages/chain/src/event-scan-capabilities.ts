/**
 * A process-local, non-serializable lease over one conservative background
 * event-scan boundary. It has no chain-head, finality or authorization
 * meaning. Consumers must re-check `holds()` after every awaited dispatch and
 * immediately before advancing or persisting their cursor.
 */
export interface EventScanHorizonLease {
  readonly throughBlockNumber: number;
  holds(): Promise<boolean>;
}

