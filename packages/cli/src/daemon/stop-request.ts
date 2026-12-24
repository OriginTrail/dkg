import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { dkgDir } from '../config.js';
import { writeFileAtomic } from './fs-utils.js';

/**
 * The file by which a command asks one worker of this home to stop. It has two
 * readers:
 *
 * - The worker acts on it as on SIGTERM. So `dkg stop` can stop a node that has
 *   no API yet without a signal, which could reach another process that has the
 *   recorded pid by now, and which ends a process on Windows before it can
 *   clean up.
 * - The supervisor starts no new worker once that one has ended. The worker's
 *   exit code does not tell it to: a signalled worker ends with 1 on Windows,
 *   which looks like a crash, and one that was about to restart still ends with
 *   the restart code.
 *
 * A request names the worker it is for, and the supervisor drops whatever
 * request is left before it starts a worker, so an old one never keeps a later
 * `dkg start` from running.
 */
export const STOP_REQUEST_FILE = 'stop-request';
const STOP_REQUEST_POLL_MS = 1_000;

function stopRequestPath(): string {
  return join(dkgDir(), STOP_REQUEST_FILE);
}

async function isRequestFor(pid: number | undefined, path: string): Promise<boolean> {
  return await readFile(path, 'utf8').catch(() => null) === String(pid);
}

/** The supervisor is sure to see it only if worker `pid` still runs once this is done. */
export async function writeStopRequest(pid: number): Promise<void> {
  await writeFileAtomic(stopRequestPath(), String(pid));
}

/** Drop the request for worker `pid`, or whichever is there when none is given. */
export async function clearStopRequest(pid?: number): Promise<void> {
  const path = stopRequestPath();
  if (pid === undefined || await isRequestFor(pid, path)) await rm(path, { force: true });
}

/** For the supervisor, once worker `pid` has ended: whether it was asked to stop. Uses the request up. */
export async function takeStopRequest(pid: number | undefined): Promise<boolean> {
  if (!await isRequestFor(pid, stopRequestPath())) return false;
  await clearStopRequest().catch(() => {});
  return true;
}

/**
 * For the command, once worker `pid` has ended: wait until the supervisor has
 * used its request up. The supervisor of a `dkg start` that comes right after
 * would otherwise drop it unread, and the old one would start a worker as well.
 * Not for long: the supervisor can be gone, or run a version without requests.
 */
export async function waitUntilStopRequestUsed(pid: number, timeoutMs = 2_000): Promise<void> {
  const path = stopRequestPath();
  const deadline = performance.now() + timeoutMs;
  while (await isRequestFor(pid, path) && performance.now() < deadline) {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
}

/**
 * For the worker: handle a request for it as it handles SIGTERM at that moment,
 * whether it is starting, running or already stopping. Lasts as long as the
 * worker, because a request can still come from a command that looked for the
 * API just before it was up. Leaves the file for the supervisor.
 */
export function watchStopRequest(): void {
  const path = stopRequestPath();
  const timer = setInterval(async () => {
    if (await isRequestFor(process.pid, path) && process.emit('SIGTERM', 'SIGTERM')) clearInterval(timer);
  }, STOP_REQUEST_POLL_MS);
  timer.unref();
}
