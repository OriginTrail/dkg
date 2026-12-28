import { removeApiPort } from '../config.js';
import { encodeForcedShutdownExitCode, raceShutdownWithTimeout } from './shutdown.js';
import type { ShutdownPolicy } from './shutdown-policy.js';
import { daemonRuntimeState } from './shutdown-wait.js';

/**
 * How a stop signal ends a worker that is still starting: the graceful shutdown
 * handlers exist only once the start is complete. A worker that the signal
 * itself kills looks like a crash to its supervisor, which starts another.
 */
export function createStartupStop(shutdownPolicy: ShutdownPolicy) {
  let ending: Promise<void> | undefined;
  const stopping = new AbortController();
  const removeStateFiles = async (): Promise<void> => {
    // The API port is this worker's as long as the pid is.
    if (await daemonRuntimeState.readPid() === process.pid) await removeApiPort();
    await daemonRuntimeState.release(process.pid);
  };
  const startupStop = {
    /** Ends what the start only waits for, such as a store that is slow to answer. */
    signal: stopping.signal,
    /** What has to be put away before the worker ends. The start sets it as it goes on. */
    cleanup: async (): Promise<void> => {},
    /** Ends the process, at the shutdown deadline at the latest. */
    run: (): Promise<void> => ending ??= (async () => {
      // Lets a checkpoint start, which listens for the same signal, note the interruption first.
      await Promise.resolve();
      const cleanup = startupStop.cleanup();
      // Once the cleanup has begun: it waits for a start that is under way, and this can end one.
      stopping.abort(new DOMException('The node was asked to stop while it was starting', 'AbortError'));
      const { forced } = await raceShutdownWithTimeout(
        cleanup.then(removeStateFiles).catch((err: unknown) => {
          console.warn(`[shutdown] Startup cleanup error: ${err instanceof Error ? err.message : String(err)}`);
        }),
        shutdownPolicy.hardTimeoutMs,
        (message) => console.warn(message),
        removeStateFiles,
      );
      process.exit(forced ? encodeForcedShutdownExitCode(0) : 0);
    })(),
    /** Waits for a stop that is under way, so for the end of the process. */
    settled: async (): Promise<void> => { await ending; },
  };
  return startupStop;
}
