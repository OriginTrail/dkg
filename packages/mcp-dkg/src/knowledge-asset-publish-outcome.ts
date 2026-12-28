/**
 * The publish tool's reply when the daemon answers 207: the asset is published
 * on-chain, and one step after it is not complete. Undefined for a complete
 * publish. Neither case may be published again.
 */
export function describePartialPublish(
  name: string,
  projectId: string,
  result: Record<string, unknown>,
): string | undefined {
  // The transaction is confirmed; the entry in the graph's catalog is not recorded yet.
  // The OpenClaw and Hermes adapters say the same (tests/fixtures/partial-outcomes.json).
  if (result.catalogObligationPending === true) {
    return `PARTIAL publish of knowledge asset '${name}' (project '${projectId}'): `
      + "The knowledge asset IS published on-chain and confirmed; only its entry in the context graph's catalog "
      + `is still pending (${String(result.error)}). Do NOT publish it again. Keep this answer and pass it to `
      + 'the node operator: it holds what completes the entry.';
  }
  // CONTRACT §1 Stage5 / §7: the asset was minted but the context-graph binding
  // FAILED. The UAL/kaId are valid, so this is neither a hard failure nor a full
  // success. A confirmed publish clears SWM, so a retry 409s VM_PUBLISH_PRECONDITION
  // and never re-binds the graph; that retry is an operator/daemon concern.
  const contextGraphError = result.contextGraphError;
  if (typeof contextGraphError === 'string' && contextGraphError.length > 0) {
    return `PARTIAL publish of knowledge asset '${name}' (project '${projectId}'): the asset IS published `
      + 'on-chain (the UAL/kaId below are valid and final) — only the context-graph binding FAILED '
      + `(${contextGraphError}). Do NOT re-publish: the asset is already minted, the publish cleared `
      + 'Shared Working Memory, and a retry will fail the VM precondition without re-binding the context '
      + 'graph. Surface this to the operator to re-attempt the context-graph binding.';
  }
  return undefined;
}
