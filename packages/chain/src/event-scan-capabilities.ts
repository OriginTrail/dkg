/**
 * A process-local, non-serializable lease over one conservative background
 * event-scan boundary. It has no chain-head, finality or authorization
 * meaning (`blocksBehindHead` is for log lines only). Consumers must re-check
 * `holds()` after every awaited dispatch and immediately before advancing or
 * persisting their cursor.
 */
export interface EventScanHorizonLease {
  readonly throughBlockNumber: number;
  /** The first block the log holds; below it a scan reads from an endpoint. */
  readonly coveredFromBlock?: number;
  readonly blocksBehindHead?: number;
  holds(): Promise<boolean>;
}
