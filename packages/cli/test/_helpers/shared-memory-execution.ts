import type { DKGAgent } from '@origintrail-official/dkg-agent';

/** Adapt transport fakes to the production discriminated execution boundary. */
export async function sharedMemoryExecutionFromTestConvenienceMethods(
  this: DKGAgent,
  peer: string,
  graphs: string[],
  options: Parameters<DKGAgent['syncSharedMemoryFromPeerDetailedExecution']>[2],
) {
  return options?.selectedSwmPriority
    ? this.syncSelectedSharedMemoryFromPeerDetailed(peer, graphs, options)
    : { kind: 'ordinary-shared-memory' as const, shared: await this.syncSharedMemoryFromPeerDetailed(peer, graphs, options) };
}
