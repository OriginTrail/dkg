import { spawn } from 'node:child_process';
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
  // Only close proves pipes have drained. A failed group signal can make
  // close unreachable, so complete all owned waits with that failure.
  let finish;
  const completion = new Promise(resolve => { finish = resolve; });
  closed.then(exit => finish({ exit }));
  if (reapOnExit) child.once('exit', () => {
    try { kill('SIGKILL'); }
    catch (cause) { finish({ failure: new ShutdownError(cause?.message ?? String(cause), { cause }) }); }
  });
  async function completed() {
    const outcome = await completion;
    if (outcome.failure) throw outcome.failure;
    return outcome.exit;
  }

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
        if (result || child.exitCode != null || child.signalCode != null) {
          await deadline(completed(), killTimeoutMs);
          return;
        }
        kill('SIGTERM');
        try { await deadline(completed(), graceMs); }
        catch (error) {
          if (error instanceof ShutdownError) throw error;
          kill('SIGKILL');
          await deadline(completed(), killTimeoutMs);
        }
      })().catch(error => {
        if (error instanceof ShutdownError) throw error;
        throw new ShutdownError(error?.message ?? String(error), { cause: error });
      });
      return stopping;
    },
    async ready(probe, { timeoutMs = 45_000, intervalMs = 100, signal } = {}) {
      return wait(timeoutMs, signal, async probeSignal => {
        const value = await Promise.race([
          completed().then(() => { throw failure(); }),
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
        const exit = await completed();
        if (exit.error || exit.code !== 0 || exit.signal) throw failure();
        return { stdout, stderr };
      });
    },
  };
  return owner;
}

// Create the POSIX group before granting ownership of its descendants.
export function spawnProcessGroup(command, args, spawnOptions = {}, options = {}) {
  const child = spawn(command, args, { ...spawnOptions, detached: true });
  const kill = signal => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  return ownProcess(child, { kill, ...options, reapOnExit: true });
}

export class ShutdownError extends Error {}
