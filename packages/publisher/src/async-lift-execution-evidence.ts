/**
 * GH#2940 — facts the CALLER proved about a failed execution attempt, beyond the error value.
 *
 * The thrown error alone cannot say whether a transaction left this node: the pre-send write-ahead
 * is the only witness, and it lives in the caller's recorder closure. This carries the witness to
 * the one place that records the failure, so nothing is ever inferred from which record fields
 * happen to be absent afterwards.
 */
export interface ExecutionFailureEvidence {
  /**
   * The write-ahead never durably recorded a transaction (`not-reached` or
   * `rolled-back-pre-send`), so no PUBLISH transaction was signed-and-sent (a TRAC approval or a
   * context-graph registration may have preceded it; neither is a publish). Absent or false means a
   * publish transaction may be on the wire, and the failure keeps its chain-proof classification.
   */
  readonly neverDispatched?: boolean;
  /**
   * The write-ahead failed, and its record, the write that takes it back, or the record of this failure may
   * still land later. Over the record of a next attempt it would replace or remove the hash of a transaction
   * that was sent, so a failed write-ahead with this fact is not repeated by itself.
   */
  readonly mayStillLand?: boolean;
}
