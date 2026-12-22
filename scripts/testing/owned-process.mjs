import { setTimeout as delay } from 'node:timers/promises';

/** Attach immediately after spawn. Services supply readiness; this utility owns lifetime. */
export function ownProcess(child, { label = 'Owned child', graceMs = 1200, killTimeoutMs = 2000, kill = signal => child.kill(signal), reapOnExit = false } = {}) {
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
  // A leader may exit while a descendant still holds the output pipes. Signal
  // the group immediately, but report errors through the same owned waits.
  let shutdownError;
  const drained = reapOnExit ? Promise.race([closed, new Promise(resolve => {
    child.once('exit', () => {
      try { kill('SIGKILL'); }
      catch (cause) {
        shutdownError = new ShutdownError(cause?.message ?? String(cause), { cause });
        resolve({ error: shutdownError });
      }
    });
  })]) : closed;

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
  async function wait(timeoutMs, signal, operation) {
    const controller = new AbortController();
    const lifetime = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    let cancel;
    try {
      signal?.throwIfAborted();
      const value = await deadline(Promise.race([
        new Promise((_, reject) => {
          cancel = () => reject(lifetime.reason);
          lifetime.addEventListener('abort', cancel, { once: true });
        }),
        operation(lifetime),
      ]), timeoutMs);
      signal?.throwIfAborted();
      if (shutdownError) throw shutdownError;
      return value;
    } catch (error) {
      controller.abort();
      await owner.stop();
      if (signal?.aborted) throw signal.reason;
      throw diagnosticError(error);
    } finally {
      if (cancel) lifetime.removeEventListener('abort', cancel);
      controller.abort();
    }
  }
  const owner = {
    child, closed,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    stop() {
      stopping ??= (async () => {
        if (shutdownError) throw shutdownError;
        if (result) return;
        kill('SIGTERM');
        try { await deadline(drained, graceMs); }
        catch {
          kill('SIGKILL');
          // Never delete a service's files or claim teardown before close.
          await deadline(drained, killTimeoutMs);
        }
        if (shutdownError) throw shutdownError;
      })().catch(error => {
        if (error instanceof ShutdownError) throw error;
        throw new ShutdownError(error?.message ?? String(error), { cause: error });
      });
      return stopping;
    },
    async ready(probe, { timeoutMs = 45_000, intervalMs = 100, signal } = {}) {
      return wait(timeoutMs, signal, async probeSignal => {
        const value = await Promise.race([
          drained.then(() => { throw failure(); }),
          (async () => {
            while (true) {
              probeSignal.throwIfAborted();
              const value = await probe({ signal: probeSignal, stdout: () => stdout });
              if (value !== undefined) return value;
              await delay(intervalMs, undefined, { signal: probeSignal });
            }
          })(),
        ]);
        if (result || spawnError || child.exitCode != null || child.signalCode != null) throw failure();
        return value;
      });
    },
    async waitForExit(timeoutMs = 300_000, signal) {
      return wait(timeoutMs, signal, async () => {
        const exit = await drained;
        if (exit.error || exit.code !== 0 || exit.signal) throw failure();
        return { stdout, stderr };
      });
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
  return ownProcess(child, { kill, ...options, reapOnExit: true });
}

export class ShutdownError extends Error {}
