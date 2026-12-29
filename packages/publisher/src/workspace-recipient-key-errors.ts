function nonEmptyAgentAddresses(agentAddresses: readonly string[]): readonly string[] {
  if (agentAddresses.length === 0) {
    throw new TypeError('WorkspaceAgentEncryptionKeyMissingError needs at least one agent address');
  }
  return [...agentAddresses];
}

/** Names a missing member key in answers, job views and logs. */
export const WORKSPACE_RECIPIENT_KEY_MISSING_CODE = 'WORKSPACE_RECIPIENT_KEY_MISSING' as const;

/**
 * No authenticated workspace encryption key is known on this node for one or
 * more recipient agents: it has neither their signed join requests nor their
 * profiles (#2849). For one agent the message stays the historical one;
 * callers that can fetch the keys read `agentAddresses`.
 */
export class WorkspaceAgentEncryptionKeyMissingError extends Error {
  readonly code = WORKSPACE_RECIPIENT_KEY_MISSING_CODE;
  /** The first agent without a key. */
  readonly agentAddress: string;
  /** Every agent without a key, in recipient order. */
  readonly agentAddresses: readonly string[];

  constructor(
    agentAddresses: readonly string[],
    message?: string,
    /** The look for a key is still to come or to end, so a later attempt can find it. */
    readonly searchUnfinished: boolean = false,
  ) {
    const [first, ...rest] = nonEmptyAgentAddresses(agentAddresses);
    super(message ?? (
      `Missing public encryption key for DKG agent ${first}`
      + (rest.length > 0 ? ` (also missing for ${rest.join(', ')})` : '')
    ));
    this.name = 'WorkspaceAgentEncryptionKeyMissingError';
    this.agentAddresses = nonEmptyAgentAddresses(agentAddresses);
    this.agentAddress = this.agentAddresses[0]!;
  }
}

/** Also recognises the error across duplicate module instances. */
export function isWorkspaceAgentEncryptionKeyMissingError(
  error: unknown,
): error is WorkspaceAgentEncryptionKeyMissingError {
  if (error instanceof WorkspaceAgentEncryptionKeyMissingError) return true;
  if (!(error instanceof Error) || error.name !== 'WorkspaceAgentEncryptionKeyMissingError') return false;
  const { agentAddress, agentAddresses } = error as { agentAddress?: unknown; agentAddresses?: unknown };
  return typeof agentAddress === 'string'
    && Array.isArray(agentAddresses)
    && agentAddresses.length > 0
    && agentAddresses.every((address) => typeof address === 'string');
}

