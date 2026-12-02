import type { CatchupSharedMemoryRequest } from '../../src/catchup-shared-memory-request.js';

export function sharedMemoryRequest(args: unknown[]) {
  if (args.length !== 1 || !args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])) {
    throw new Error('Expected one named shared-memory request');
  }
  return args[0] as CatchupSharedMemoryRequest;
}
