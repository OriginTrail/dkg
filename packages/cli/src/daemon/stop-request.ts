import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dkgDir } from '../config.js';

/**
 * The file by which a command that stops the node with a signal tells the
 * supervisor so. How the worker then ends does not say it: Windows ends a
 * signalled process at once with exit code 1, which looks like a crash, and a
 * worker that was about to restart still exits with the restart code. In both
 * cases the supervisor started a new worker after `dkg stop` had said
 * "Stopped.".
 *
 * A request names the one worker it is for, and the supervisor drops whatever
 * request is left before it starts a worker, so an old one never keeps a later
 * `dkg start` from running.
 */
export const STOP_REQUEST_FILE = 'stop-request';

function stopRequestPath(): string {
  return join(dkgDir(), STOP_REQUEST_FILE);
}

/** Ask the supervisor to start no new worker once worker `pid` has ended. */
export async function writeStopRequest(pid: number): Promise<void> {
  await writeFile(stopRequestPath(), String(pid));
}

export async function clearStopRequest(): Promise<void> {
  await rm(stopRequestPath(), { force: true });
}

/** For the supervisor, once worker `pid` has ended: whether it was asked to stop. Uses the request up. */
export async function takeStopRequest(pid: number | undefined): Promise<boolean> {
  const requested = await readFile(stopRequestPath(), 'utf8').catch(() => null);
  if (requested === null || requested !== String(pid)) return false;
  await clearStopRequest().catch(() => {});
  return true;
}
