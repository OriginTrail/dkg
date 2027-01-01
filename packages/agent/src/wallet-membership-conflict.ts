export class WalletMembershipConflictError extends Error {
  readonly code = 'CONTEXT_GRAPH_WALLET_MEMBERSHIP';
  constructor(contextGraphId: string) {
    super(`Private context graph "${contextGraphId}" uses wallet membership. ` +
      'A peer invitation cannot start a node list on this graph.');
    this.name = 'WalletMembershipConflictError';
  }
}
