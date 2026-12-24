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
  const removeStateFiles = async (): Promise<void> => {
    // The API port is this worker's as long as the pid is.
    if (await daemonRuntimeState.readPid() === process.pid) await removeApiPort();
    await daemonRuntimeState.release(process.pid);
  };
  const startupStop = {
    /** What has to be put away before the worker ends. The start sets it as it goes on. */
    cleanup: async (): Promise<void> => {},
    /** Ends the process, at the shutdown deadline at the latest. */
    run: (): Promise<void> => ending ??= (async () => {
      // Lets a checkpoint start, which listens for the same signal, note the interruption first.
      await Promise.resolve();
      const { forced } = await raceShutdownWithTimeout(
        startupStop.cleanup().then(removeStateFiles).catch((err: unknown) => {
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
