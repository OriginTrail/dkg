import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/** Attach immediately after spawn. Services supply readiness; this utility owns lifetime. */
export function ownProcess(child, { label = 'Owned child', graceMs = 1200, killTimeoutMs = 2000, kill = signal => child.kill(signal) } = {}) {
  let stdout = '';
  let stderr = '';
  let spawnError;
  let result;
  let stopping;
  const capture = (previous, chunk) => (previous + chunk.toString()).slice(-2 * 1024 * 1024);
  const onStdout = (chunk) => { stdout = capture(stdout, chunk); };
  const onStderr = (chunk) => { stderr = capture(stderr, chunk); };
  const onError = (error) => { spawnError = error; };
  child.stdout?.on('data', onStdout);
  child.stderr?.on('data', onStderr);
  child.once('error', onError);
  // close, not exit, proves stdio has drained and retains late failure diagnostics.
  const closed = new Promise((resolve) => child.once('close', (code, signal) => {
    result = { code, signal, error: spawnError };
    child.stdout?.off('data', onStdout);
    child.stderr?.off('data', onStderr);
    child.off('error', onError);
    resolve(result);
  }));
  const failure = () => new Error(`${label} closed (code ${result?.code}, signal ${result?.signal})${spawnError ? `: ${spawnError.message}` : ''}`);
  const diagnosticError = (error) => new Error(`${error.message}\nstderr: ${stderr}\nstdout: ${stdout}`, { cause: error });
  async function deadline(promise, timeoutMs) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }
  const owner = {
    child, closed,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    stop() {
      stopping ??= (async () => {
        if (result) return;
        kill('SIGTERM');
        try { await deadline(closed, graceMs); }
        catch {
          kill('SIGKILL');
          // Never delete a service's files or claim teardown before close.
          await deadline(closed, killTimeoutMs).catch(error => {
            throw new ShutdownError(error.message, { cause: error });
          });
        }
      })();
      return stopping;
    },
    async ready(probe, { timeoutMs = 45_000, intervalMs = 100, signal } = {}) {
      const controller = new AbortController();
      const probeSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      let onAbort;
      try {
        signal?.throwIfAborted();
        const value = await deadline(Promise.race([
          closed.then(() => { throw failure(); }),
          ...(signal ? [new Promise((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
          })] : []),
          (async () => {
            while (true) {
              probeSignal.throwIfAborted();
              const value = await probe({ signal: probeSignal, stdout: () => stdout });
              if (value !== undefined) return value;
              await delay(intervalMs, undefined, { signal: probeSignal });
            }
          })(),
        ]), timeoutMs);
        if (result || spawnError || child.exitCode != null || child.signalCode != null) throw failure();
        return value;
      } catch (error) {
        controller.abort();
        await owner.stop();
        throw diagnosticError(error);
      } finally {
        controller.abort();
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    },
    async waitForExit(timeoutMs = 300_000) {
      try {
        const exit = await deadline(closed, timeoutMs);
        if (exit.error || exit.code !== 0 || exit.signal) throw failure();
        return { stdout, stderr };
      } catch (error) {
        await owner.stop();
        throw diagnosticError(error);
      }
    },
  };
  return owner;
}

/** POSIX child spawned with detached:true. Reap descendants on leader exit,
 * including when they inherited a pipe that would otherwise postpone close. */
export function ownProcessGroup(child, options = {}) {
  const kill = signal => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  child.once('exit', () => kill('SIGKILL'));
  return ownProcess(child, { ...options, kill });
}

export class ShutdownError extends Error {}

/** Run one command to completion. An abort or timeout waits for the group to retire. */
export async function runOwnedCommand(label, command, args, options, signal, timeoutMs) {
  signal?.throwIfAborted();
  const child = spawn(command, args, { ...options, detached: true });
  const owner = ownProcessGroup(child, { label });
  const abort = () => { void owner.stop().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const result = await owner.waitForExit(timeoutMs);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    if (error instanceof ShutdownError) throw error;
    if (signal?.aborted) throw signal.reason;
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
