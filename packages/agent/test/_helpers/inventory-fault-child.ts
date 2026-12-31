import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { ownProcess } from '../../../../scripts/testing/owned-process.mjs';

export interface InventoryFaultChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Own the child from spawn through closed stdio, including a failed boundary wait or assertion. */
export async function runInventoryChildAtBoundary(
  child: ChildProcessWithoutNullStreams,
  boundary: string,
  atBoundary: () => Promise<void> = async () => {},
  timeoutMs = 15_000,
): Promise<InventoryFaultChildResult> {
  const owner = ownProcess(child, {
    label: `Inventory child waiting for ${boundary}`,
    // Fault injection must crash, never run graceful-shutdown handlers.
    kill: () => { child.kill('SIGKILL'); },
  });
  try {
    await owner.ready(({ stdout }) => stdout().includes(`BOUNDARY:${boundary}\n`) ? true : undefined,
      { timeoutMs, intervalMs: 10 });
    await atBoundary();
  } catch (error) {
    await owner.stop();
    // The owner retains the actual spawn error after draining/closing its pipes.
    // Keep its identity (e.g. ENOENT), or the original boundary assertion.
    throw (await owner.closed).error ?? error;
  } finally {
    await owner.stop();
  }
  const { code, signal } = await owner.closed;
  return { code, signal, stdout: owner.stdout, stderr: owner.stderr };
}
