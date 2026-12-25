import { toErrorMessage } from '@origintrail-official/dkg-core';
import type { ActionOpts } from '../cli-helpers.js';
import { subGraphName } from './knowledge-asset-options.js';

export async function runAction(
  action: () => Promise<void>,
  printFailure: (err: unknown) => void = (err) => console.error(toErrorMessage(err)),
): Promise<void> {
  try {
    await action();
  } catch (err) {
    printFailure(err);
    process.exit(1);
  }
}

export function publishNextCommand(name: string, contextGraphId: string, opts: ActionOpts): string {
  return `dkg ka publish-async ${name} --context-graph-id ${contextGraphId}${subGraphName(opts) ? ` --sub-graph-name ${subGraphName(opts)}` : ''}`;
}

export function shareCommand(name: string, contextGraphId: string, opts: ActionOpts): string {
  return `dkg ka share ${name} --context-graph-id ${contextGraphId}${subGraphName(opts) ? ` --sub-graph-name ${subGraphName(opts)}` : ''}`;
}
